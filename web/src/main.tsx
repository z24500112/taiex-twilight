import './theme.css'
import { pinePreviewEnabled } from './pine-release'
import { ThemeProvider, useTheme } from './theme'
import { ThemeSwitch } from './components/ThemeSwitch'
import type {PickChartDate} from './components/StrategyChartDate'
import {CapitalValue,CapitalFilter} from './components/Capital'
import { AdminOnly } from './components/AdminOnly'
import {isMarketID} from './market-data'
import type {InstitutionRounding,InstitutionRoundingModes} from './chip-history'
import {useHistoryResource} from './components/HistoryResource'
import { AnalysisDateStatus } from './components/AnalysisDateStatus'
import {StockHistory,CoverageDetails} from './components/StockHistory'
import { PipelineProgress, JobProcessing } from './components/PipelineProgress'
import {WatchGroupPicker,WatchGroupManager} from './components/WatchGroups'
import { WatchlistImport } from './components/WatchlistImport'
import { MailSettings } from './components/EmailVerification'
import { MarginRatioSettings } from './components/MarginRatioSettings'
import { PineChartEngineSettings, PineEngineSettings } from './components/PineEngineSettings'
import { PositionReminders, remindersEvent } from './components/PositionReminders'
import { useModules } from './modules'
import { navigationForCapabilities } from './navigation'
import { deliveryFromURL, type NotifyTask } from './notifications'
import { MyTasks } from './components/MyTasks'
import { NotifyDrawer } from './components/NotifyDrawer'
import { JobList, jobSubject } from './components/JobList'
import { AccountDrawer } from './components/AccountDrawer'
import './otp.css'
import { PasskeyReminder } from './components/Passkeys'
import { markPhone, settlePhone, usePhone } from './phone'
import { StockPhone } from './components/StockPhone'
import { PhoneShell } from './components/PhoneShell'
import { PhoneAbout, PhoneBehind, PhoneFind, StockCard, useListView, type Fact } from './components/PhoneList'
import { AuthContext,MemberAuth,MemberManagement,SourceDiagnostics,useManageData,useAuth,memberRoles } from './components/Membership'
import { UpdateGate } from './components/UpdateGate'
import { publicText,sourceLabel } from './display'
import { awaitsOfficialDay, currentQuotes, type MarketSession } from './realtime'
import { useTaipeiDate, useResource, useMarketSession } from './components/DataHooks'
import { ClosureLine } from './components/ClosureLine'
import { Screeners } from './components/Screeners'
import './research.css'
import { Strategies } from './components/Strategies'
import { Backtests } from './components/Backtests'
import { commentsReadEvent } from './components/BacktestSharing'
import { Term, GlossaryText } from './components/Glossary'
import { PanelLayoutProvider, StockList, StrategyInspector, TaskSummary } from './components/WorkbenchTools'
import { WorkbenchSide } from './components/WorkbenchChips'
import { CompanyProfile } from './components/CompanyProfile'
import { ValuationCharts } from './components/ValuationCharts'
import { TabList, useStoredChoice } from './components/TabList'
import { MarketColumnPicker, useMarketColumns } from './components/MarketColumns'
import { compactMarketColumns, marketColumnLabels, visibleMarketColumns, type MarketColumnKey, type MarketColumnSetting } from './market-columns'
import './indicators.css'
import { QualityTracker, QualityDetail, InstitutionalIndicators } from './components/Quality'
import { ShareActionChecks } from './components/ShareActionChecks'
import { conditionName, DirectionMetrics } from './components/DirectionMetrics'
import { DirectionDialog, directionLabel, type DirectionColumn, type SelectedDirection } from './components/DirectionDialog'
import { withLiveDay } from './chart'
import React, { useEffect, useState, useCallback, useLayoutEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { api, post, setCSRF, fmt, pct, dateText, timeText, today, yearsAgo, labels, type Row } from './api'
import { changeTone, formatChangePercent, formatSigned } from './chart'
import { PriceChart } from './components/PriceChart'
import { ChartTagScope } from './components/ChartTags'
import type { ChipHistory } from './chip-history'
import { JobRetrySchedule } from './components/JobRetrySchedule'
import './style.css'
import './sidebar.css'
import { Sidebar } from './components/Sidebar'
import { ManualLink } from './components/ManualLink'
import { StrategyModulesButton } from './components/StrategyModules'
import { Accordion } from './components/Accordion'
const RealtimePage = React.lazy(() => import('./components/Realtime').then(m => ({ default: m.RealtimePage })))
const MarketData = React.lazy(() => import('./components/MarketData').then(m => ({ default: m.MarketData })))
const HeatmapPage = React.lazy(() => import('./components/Heatmap').then(m => ({ default: m.HeatmapPage })))
const IndustryFlowPage = React.lazy(() => import('./components/IndustryFlow').then(m => ({ default: m.IndustryFlowPage })))
const PineWorkspace = pinePreviewEnabled ? React.lazy(() => import('./components/PineWorkspace')) : () => null
const PineNotify = React.lazy(() => import('./components/PineNotify'))
const MarketNews = React.lazy(() => import('./components/MarketNews'))
const Notifications = React.lazy(() => import('./components/Notifications'))
const NotifyAdmin = React.lazy(() => import('./components/NotifyAdmin'))
const AIConnections = React.lazy(() => import('./components/AIConnections'))
const AIAdmin = React.lazy(() => import('./components/AIAdmin'))
const AIConsent = React.lazy(() => import('./components/AIConsent').then(m => ({ default: m.AIConsent })))
const DispositionPage = React.lazy(() => import('./components/DispositionPage'))
const MarketCalendar = React.lazy(() => import('./components/MarketCalendar'))
const DaytradePage = React.lazy(() => import('./components/DaytradePage'))
const IntradayChart = React.lazy(() => import('./components/IntradayChart').then(m => ({ default: m.IntradayChart })))
const DataExplorer = React.lazy(() => import('./components/DataExplorer').then(m => ({ default: m.DataExplorer })))
const DatasetCenter = React.lazy(() => import('./components/DataExplorer').then(m => ({ default: m.DatasetCenter })))


const iconPaths: Record<string, React.ReactNode> = {
  grid: <><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></>,
  chart: <><path d="M3 3v18h18M7 14l4-5 4 3 6-8"/></>,
  star: <path d="m12 3 2.8 5.8 6.4.9-4.6 4.5 1.1 6.4-5.7-3-5.7 3 1.1-6.4-4.6-4.5 6.4-.9z"/>,
  database: <><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0"/></>,
  upload: <><path d="M12 16V3m-5 5 5-5 5 5M4 16v5h16v-5"/></>,
  sliders: <><path d="M4 6h16M4 12h16M4 18h16"/><circle cx="9" cy="6" r="2"/><circle cx="16" cy="12" r="2"/><circle cx="8" cy="18" r="2"/></>,
  users: <><circle cx="9" cy="8" r="3"/><path d="M3 21v-2a6 6 0 0 1 12 0v2M16 5a3 3 0 0 1 0 6M21 21v-2a6 6 0 0 0-4-5.65"/></>,
  settings: <><circle cx="12" cy="12" r="3"/><path d="m9 3-1 3-3 1-2 3 2 2-1 3 3 2 2 3 3-1 3 1 2-3 3-2-1-3 2-2-2-3-3-1-1-3z"/></>,
  search: <><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></>,
  arrow: <path d="M5 12h14m-5-5 5 5-5 5"/>,
  refresh: <><path d="M20 8a8 8 0 1 0 0 8M20 3v5h-5"/></>,
  close: <path d="m6 6 12 12M6 18 18 6"/>,
  lock: <><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3"/></>,
  logout: <><path d="M10 3H4v18h6M9 12h12m-4-4 4 4-4 4"/></>,
  calendar: <><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4M17 3v4M3 10h18"/></>,
  check: <path d="m5 12 4 4L19 6"/>,
  pause: <><path d="M8 5v14M16 5v14"/></>,
  play: <path d="m8 4 12 8-12 8z"/>,
  info: <><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7v1"/></>,
  bolt: <path d="m13 2-9 12h7l-1 8 10-13h-7z"/>,
  link: <><path d="M9 7V3M15 7V3"/><path d="M6 7h12v5a6 6 0 0 1-12 0z"/><path d="M12 18v4"/></>,
  bell: <><path d="M6 17V11a6 6 0 0 1 12 0v6l2 2H4z"/><path d="M10 21a2 2 0 0 0 4 0"/></>,
  speaker: <><path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/><path d="M19.5 5.5a9 9 0 0 1 0 13"/></>,
  alert: <><path d="M12 3 2.5 20h19z"/><path d="M12 10v4.5M12 17.2v.3"/></>,
}
function Icon({ name, size = 18 }: { name: string; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{iconPaths[name] || iconPaths.chart}</svg>
}
function Badge({ value, text }: { value: string; text?: string }) { return <span className={'badge ' + value}>{text || labels[value] || value}</span> }
function Empty({ title = '還沒有可顯示的資料', text = '資料匯入完成後，結果會顯示在這裡。', action }: { title?: string; text?: string; action?: React.ReactNode }) {
  return <div className="empty"><div className="empty-icon"><Icon name="chart" size={30}/></div><h3>{title}</h3><p>{text}</p>{action}</div>
}
function useData<T = any>(path: string | null, interval = 0) {
  const [data, setData] = useState<T | null>(null), [error, setError] = useState(''), [loading, setLoading] = useState(true)
  const seq = useRef(0)
  const reload = useCallback(async () => {
    if (!path) { setLoading(false); return }
    const id = ++seq.current
    try { const value = await api<T>(path); if (id === seq.current) { setData(value); setError('') } }
    catch (e) { if (id === seq.current) setError((e as Error).message) }
    finally { if (id === seq.current) setLoading(false) }
  }, [path])
  useEffect(() => { setData(null); setLoading(true); reload(); const timer = interval ? window.setInterval(reload, interval) : 0; return () => { seq.current++; if (timer) clearInterval(timer) } }, [reload, interval])
  return { data, error, loading, reload }
}
function Notice({ error }: { error: string }) { return error ? <div className="notice error"><Icon name="info"/>{publicText(error)}</div> : null }
function Logo() { return <div className="brand"><span className="brand-mark"><i/><i/><i/><i/></span><span>暮盤<small>AFTER HOURS</small></span></div> }
type Selection = { date: string; rule: string; dateMode?: "latest" | "fixed" }
const query = (s: Selection) => new URLSearchParams({ date: s.date, profile: 'finmind', rule_id: s.rule }).toString()

function App() {
  const [accountOpen,setAccountOpen]=useState(false)
  const [resetRequested,setResetRequested]=useState(()=>location.hash.startsWith('#reset-password=')||location.hash.startsWith('#reset-otp='))
  const [resetEntry,setResetEntry]=useState(0)
  useEffect(()=>{
    const enterReset=()=>{
      if(!location.hash.startsWith('#reset-password=')&&!location.hash.startsWith('#reset-otp='))return
      setAccountOpen(false);setResetRequested(true);setResetEntry(n=>n+1)
    }
    window.addEventListener('hashchange',enterReset)
    return()=>window.removeEventListener('hashchange',enterReset)
  },[])
  const phone = usePhone()
  const themeAccount = useTheme().account
  const [auth, setAuth] = useState<any>(null), [setup, setSetup] = useState(false), [booting, setBooting] = useState(true), [bootError, setBootError] = useState('')
  const [view, setView] = useState(new URLSearchParams(location.search).has('notify_delivery')?'notify':new URLSearchParams(location.search).has('market_id')?'marketdata':new URLSearchParams(location.search).get('symbol')?'research':new URLSearchParams(location.search).has('screen_run')?'screeners':['ai','flow','disposition','daytrade','calendar'].includes(new URLSearchParams(location.search).get('view')||'')?new URLSearchParams(location.search).get('view')!:'overview'), [selection, setSelection] = useState<Selection>({ dateMode: new URLSearchParams(location.search).get('date_mode')==='latest'||!new URLSearchParams(location.search).get('date')?'latest':'fixed', date: new URLSearchParams(location.search).get('date_mode')==='latest'?'':new URLSearchParams(location.search).get('date')||'', rule: new URLSearchParams(location.search).get('rule_id')||'' })
  useLayoutEffect(() => settlePhone(), [view])
  useEffect(() => {
    const params = new URLSearchParams(location.search)
    if (!params.has('profile')) return
    params.delete('profile')
    history.replaceState(null, '', location.pathname + (params.size ? '?' + params.toString() : '') + location.hash)
  }, [])
  const [qualityDetail, setQualityDetail] = useState<{symbol:string;date:string;tab?:string;hornLookback?:60|120}|null>(null)
  const [symbol, setSymbol] = useState<string | null>(new URLSearchParams(location.search).get('symbol')), [toast, setToast] = useState('')
  // 通行密鑰: the reminder after signing in with the password.
  const [passkeyReminder, setPasskeyReminder] = useState(false), [accountTab, setAccountTab] = useState('profile')
  function onAuth(data: any) { setCSRF(data.csrf); setAuth(data.user); setResetRequested(false) }
  const boot = useCallback(async () => {
    setBootError(''); setBooting(true)
    try { const st = await api('/auth/status'); setSetup(st.needs_setup); if (!st.needs_setup) { try { const current=await api('/auth/me');setCSRF(current.csrf);setAuth(current.user) } catch { setAuth(null) } } }
    catch (e) { setBootError((e as Error).message) } finally { setBooting(false) }
  }, [])
  // The theme follows the signed-in account from device to device.
  useEffect(() => themeAccount(auth?.id), [auth?.id, themeAccount])
  useEffect(() => { boot(); const expire = () => { setAccountOpen(false);setAuth(null); setToast('登入已失效，請重新登入') }; window.addEventListener('session-expired', expire); return () => window.removeEventListener('session-expired', expire) }, [boot])
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(''), 5500); return () => clearTimeout(t) }, [toast])
  useEffect(() => {
    if (auth && ((view === 'members' || view === 'notify-admin' || view === 'ai-admin') && !auth.capabilities?.manage_members || view === 'settings' && !auth.capabilities?.manage_sources || view === 'margin-levels' && !auth.capabilities?.manage_rules)) setView('overview')
  }, [auth, view])
  const rules = useData(auth ? '/rules' : null)
  const marketSession = useMarketSession(!!auth)
  // Comments on the member's backtests (and those they joined) not read yet: a count beside 回測結果.
  // 個股提醒 (a module): in the menu, with how many are not yet looked at, of who has it on.
  const reminding = !!useModules(auth ? Number(auth.id) : undefined).modules?.reminders
  const reminderCount = useResource<{ unseen: number }>(auth && reminding ? '/position-reminders?count=1' : null, 60000, auth ? String(auth.id) : '')
  const reloadReminders = reminderCount.reload
  useEffect(() => { const f = () => void reloadReminders(); window.addEventListener(remindersEvent, f); return () => window.removeEventListener(remindersEvent, f) }, [reloadReminders])
  // AI 連線: whether the member has the page, how many AI are in, and for an
  // administrator the sites that wait to be let in.
  const aiState = useResource<{ open: boolean; connected: number; sites_waiting: number }>(auth ? '/ai/summary' : null, 60000, auth ? String(auth.id) : '')
  const unreadComments = useResource<{ total: number }>(auth ? '/backtest-comments/unread' : null, 60000, auth ? String(auth.id) : '')
  const reloadUnread = unreadComments.reload
  useEffect(() => { const refresh = () => { void reloadUnread() }; window.addEventListener(commentsReadEvent, refresh); return () => window.removeEventListener(commentsReadEvent, refresh) }, [reloadUnread])
  // 通知設定: today's pushes beside the menu item, and the delivery a clicked
  // notification opens (the service worker asks an open page to show it).
  // The top bar's and 通知設定's count: the member's unread pushes (user,
  // 2026-12-21), refreshed as pushes come and as they are read.
  const notifyToday = useResource<{ today: number; unread: number }>(auth ? '/notify/deliveries?summary=1' : null, 60000, auth ? String(auth.id) : '')
  const notifyReload = notifyToday.reload
  useEffect(() => {
    const read = () => void notifyReload()
    window.addEventListener('notify-read', read)
    return () => window.removeEventListener('notify-read', read)
  }, [notifyReload])
  const [notifyDelivery, setNotifyDelivery] = useState(deliveryFromURL(location.href, location.origin))
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return
    const open = (event: MessageEvent) => {
      if (event.data?.type === 'notify-received') void notifyToday.reload()
      if (event.data?.type !== 'notify-open') return
      const id = deliveryFromURL(String(event.data.url), location.origin)
      if (!id) return
      const q = new URLSearchParams(location.search); q.set('notify_delivery', String(id)); history.replaceState(null, '', location.pathname + '?' + q)
      setSymbol(null); setView('notify'); setNotifyDelivery(id); void notifyToday.reload()
    }
    navigator.serviceWorker.addEventListener('message', open)
    return () => navigator.serviceWorker.removeEventListener('message', open)
  }, [notifyToday.reload])
  const [jobPage, setJobPage] = useState(1), [jobPageSize, setJobPageSize] = useState(10)
  // The top bar's 通知歷史 panel.
  const [notifyHistory, setNotifyHistory] = useState(false)
  // A Pine 腳本通知 run opened from the task list, until the member leaves the page.
  const [pineRun, setPineRun] = useState<{ rule: number; run: number } | null>(null)
  // The day 股市行事曆 opens at, from a notice of a closure.
  const [calendarDate, setCalendarDate] = useState('')
  const [jobState, setJobState] = useState(''),[jobKind,setJobKind]=useState(''),[jobSearch,setJobSearch]=useState(''),[jobScope,setJobScope]=useState(''),[runID,setRunID]=useState<number|undefined>(),[batchID,setBatchID]=useState<number|undefined>(),[listTurn,setListTurn]=useState(0)
  // Each result a notification opens starts its page anew.
  const [taskTurn, setTaskTurn] = useState(0)
  // What it was opened for, until its page has shown it.
  const [openedTask, setOpenedTask] = useState<NotifyTask | null>(null)
  // The tab 通知設定 opens on, when another page leads there.
  const [notifyStart, setNotifyStart] = useState<'rules' | 'methods'>('rules')
  const [notifyAdminStart, setNotifyAdminStart] = useState<'bindings'|'bot'>('bindings')
  useEffect(() => { setJobState(''); setJobKind(''); setJobSearch(''); setJobScope(''); setJobPage(1) }, [auth?.id, auth?.role])
  const jobData = useResource(auth ? '/jobs?' + new URLSearchParams({ page: String(jobPage), page_size: String(jobPageSize), state: jobState,kind:jobKind,q:jobSearch,scope:jobScope }) : null, 8000, auth ? `${auth.id}:${auth.role}` : '')
  useEffect(() => { if (jobData.data?.page && jobData.data.state === jobState) setJobPage(jobData.data.page) }, [jobData.data, jobState])
  const overview = useData(auth ? '/overview?' + query(selection) : null, 20000)
  const [latestFormal,setLatestFormal]=useState('')
  useEffect(()=>{const d=overview.data?.stats?.last_date?.slice(0,10);if(d)setLatestFormal(old=>d>old?d:old)},[overview.data?.stats?.last_date])
  useEffect(()=>{if(selection.dateMode==='latest'&&latestFormal&&selection.date!==latestFormal)setSelection(old=>({...old,date:latestFormal}))},[latestFormal,selection.dateMode,selection.date])
  const actualSelection = { ...selection, date: selection.date || latestFormal || overview.data?.date || '' }
  useEffect(()=>{if(symbol)return;const q=new URLSearchParams(location.search);q.set('date_mode',selection.dateMode||'fixed');if(selection.dateMode==='latest')q.delete('date');else if(selection.date)q.set('date',selection.date);history.replaceState(null,'',location.pathname+'?'+q)},[symbol,selection.date,selection.dateMode])
  async function logout() { try { await post('/auth/logout'); setAuth(null); setSetup(false) } catch (e) { setToast((e as Error).message) } }
  if (booting) return <div className="boot"><Logo/><span className="spinner"/>正在載入研究工作台</div>
  if (bootError) return <div className="boot"><Logo/><Notice error={bootError}/><button onClick={boot}>重新連線</button></div>
  if (!auth || resetRequested) return <MemberAuth key={resetEntry} setup={setup} onAuth={r=>{onAuth(r);setPasskeyReminder(!r.passkey)}} onReset={()=>{setAuth(null);setResetRequested(false)}}/>
  const canManageMembers = !!auth.capabilities?.manage_members
  const canManageData = !!auth.capabilities?.manage_data
  const visibleNavGroups = navigationForCapabilities(auth.capabilities, reminding, !!aiState.data?.open)
  const navs = visibleNavGroups.flatMap(group=>group.items.map(item=>[item.id,item.icon,item.label]))
  const activeJob = jobData.data?.active_job
  const navigate = (v: string) => { setCalendarDate(''); setNotifyStart('rules'); setNotifyAdminStart('bindings'); if(v!=='pine-notify')setPineRun(null); if(v!=='marketdata'){const q=new URLSearchParams(location.search);for(const k of ['market_id','market_date','market_interval','market_session'])q.delete(k);history.replaceState(null,'',location.pathname+'?'+q)}; if(v!=='notify'){const q=new URLSearchParams(location.search);if(q.has('notify_delivery')){q.delete('notify_delivery');history.replaceState(null,'',location.pathname+'?'+q)};setNotifyDelivery(0)}; if ((v === 'members' || v === 'notify-admin' || v === 'ai-admin') && !canManageMembers || v === 'settings' && !auth.capabilities?.manage_sources || v === 'margin-levels' && !auth.capabilities?.manage_rules) return; setView(v); window.scrollTo({ top: 0 }) }
  // 回測結果, at a backtest or at a comparison's report; from the menu, its list.
  const openRun = (id: number) => { setBatchID(undefined); setRunID(id); navigate('backtests') }
  const openBatch = (id: number) => { setRunID(undefined); setBatchID(id); navigate('backtests') }
  // A finished task's result (任務完成通知, 通知歷史): each page takes its run afresh.
  const openTask = (task: NotifyTask) => {
    setNotifyHistory(false); setSymbol(null); setTaskTurn(n => n + 1)
    setOpenedTask(task.kind === 'screening' ? task : null)
    if (task.kind === 'screening') {
      const q = new URLSearchParams(location.search); if (task.run) q.set('screen_run', String(task.run)); else q.delete('screen_run'); q.delete('screen_date'); history.replaceState(null, '', location.pathname + '?' + q)
      navigate('screeners')
    } else if (task.kind === 'backtest') openRun(task.run)
    else if (task.kind === 'backtest_batch') openBatch(task.run)
    else if (task.kind === 'disposition') navigate('disposition')
    else if (task.kind === 'reminder') navigate('reminders')
    else if (task.kind === 'closure') { navigate('calendar'); setCalendarDate(task.date || '') }
    else if (task.kind === 'ai') navigate('ai')
    else if (task.kind === 'passkey') { setAccountTab('passkeys'); setAccountOpen(true) }
    else if (task.kind === 'industry_flow') navigate('flow')
    else { navigate('pine-notify'); setPineRun({ rule: task.rule || 0, run: task.run }) }
  }
  const about=({ overview: '用有依據的訊號，整理今天的市場。', market: '從全市場中，找到符合你分析條件的標的。', calendar: '哪幾天休市、為什麼休市，還有結算日、財報期限與你自選股的重要日子。', disposition: '交易所處置中的股票、只差一次就處置的股票，以及隔天會不會被處置的推論。', watch: '留意你關注的股票，追蹤每一天的變化。', marketdata:'加權、櫃買指數與臺指期日夜盤，合約和交易日清楚呈現。', realtime: '盤中價格、量能與你關注的股票。', heatmap: '從產業板塊，看見市場的溫度。', flow: '錢往哪些產業集中、從哪裡離開、是誰在買賣，按天或按月播放。', data: canManageData ? '查看排程進度、等待原因與需要處理的工作。' : '查看自己的快速選股、回測與腳本通知進度。', research: '在同一個工作台查看價格、籌碼與策略判定。', screeners: '組合多條件，從正式日線資料找出標的。', 'pine-notify': '每天盤後用你的 Pine 腳本掃描股票，把 K 線上出現的標記文字寄給你。', 'notify': '盤中新符合條件的股票、任務的開始與完成、每晚的處置股推論，推播到瀏覽器、Telegram 與 Discord。', strategies: '組合條件、發布策略，再以歷史資料檢驗。', reminders: '進場後第幾天、或某個條件成立時，提醒你回來看這檔股票。', backtests: '查看交易、淨值與每次執行的資料依據。', rules: '保留你的 SOP，讓每一次調整都可追溯。', members: '審核會員申請，管理角色、登入權限與密碼重設。', 'notify-admin': '查看每位會員綁定的通知方式與送出的通知，設定網站的 Telegram 機器人。', ai: '讓你平常用的 AI 直接查股票、建選股、跑回測。', 'ai-admin': '查看每位會員接上的 AI 與操作紀錄，決定誰可以使用。', 'margin-levels': '依股本級距設定融資占股本比的門檻，個股頁的融資分頁與 K 線都照這裡判斷。', settings: '管理資料來源、寄信服務與診斷。' } as Row)[view]
  const menuBadges={backtests:unreadComments.data?.total||0,reminders:reminderCount.data?.unseen||0,notify:notifyToday.data?.unread||0,ai:aiState.data?.connected||0,'ai-admin':aiState.data?.sites_waiting||0}
  const openMenu=(v: string) => { if (v === 'backtests') { setRunID(undefined); setBatchID(undefined); setListTurn(n => n + 1) } navigate(v) },openAccount=()=>{setAccountTab('profile');setAccountOpen(true)}
  // The newest day and another one, and the rules it is judged by: in the heading, or behind the phone's own button.
  const dateChoice=['overview', 'market', 'watch', 'research'].includes(view) && <div className="selection-bar"><label className="date-select"><Icon name="calendar" size={16}/><input aria-label="分析日期" type="date" value={actualSelection.date} max={today()} onChange={e => setSelection({ ...selection, date: e.target.value, dateMode:"fixed" })}/></label><button className="subtle" onClick={() => setSelection({ ...selection, date: '', dateMode:'latest' })}><Icon name="refresh" size={16}/>最新盤後</button></div>
  const ruleChoice=<label className="version-select"><span>規則版本</span><select value={selection.rule} onChange={e => setSelection({ ...selection, rule: e.target.value })}><option value="">目前最新版本</option>{rules.data?.items?.map((r: Row) => <option key={r.id} value={r.id}>{r.name}</option>)}</select></label>
  const notices=notifyHistory && <NotifyDrawer icon={(name, size) => <Icon name={name} size={size}/>}
    onClose={() => { setNotifyHistory(false); document.querySelector<HTMLButtonElement>('.notify-bell')?.focus() }}
    onTask={openTask}
    onOpen={id => { setNotifyHistory(false); const q = new URLSearchParams(location.search); q.set('notify_delivery', String(id)); history.replaceState(null, '', location.pathname + '?' + q); setSymbol(null); navigate('notify'); setNotifyDelivery(id) }}
    onSettings={() => { setNotifyHistory(false); setSymbol(null); navigate('notify') }}/>
  const page=<>
  {['overview','market','watch','research'].includes(view) && <AnalysisDateStatus selected={actualSelection.date} mode={selection.dateMode} latest={latestFormal} onLatest={()=>setSelection({...selection,date:'',dateMode:'latest'})}/>}
  {view === 'overview' && <Overview data={overview.data} error={overview.error} loading={overview.loading} selection={actualSelection} openStock={setSymbol} navigate={navigate} notify={setToast}/>}
  {(view === 'market' || view === 'watch') && <Market key={view} selection={actualSelection} watchOnly={view === 'watch'} openStock={setSymbol} notify={setToast}/>}
  {view === 'disposition' && <React.Suspense fallback={<div className="loading-row" role="status">載入處置股…</div>}><DispositionPage openStock={setSymbol} notify={setToast}/></React.Suspense>}
  {view === 'calendar' && <React.Suspense fallback={<div className="loading-row" role="status">載入行事曆…</div>}><MarketCalendar openStock={setSymbol} openDate={calendarDate}/></React.Suspense>}
  {view === 'daytrade' && <React.Suspense fallback={<div className="loading-row" role="status">載入當沖名單…</div>}><DaytradePage openStock={setSymbol}/></React.Suspense>}
  {view === 'marketdata' && <MarketData initialID={new URLSearchParams(location.search).get('market_id')||'FUT:TX:NEAR'}/>}
  {view === 'realtime' && <RealtimePage openStock={setSymbol}/>}
  {view === 'heatmap' && <HeatmapPage openStock={setSymbol}/>}
  {view === 'flow' && <React.Suspense fallback={<div className="loading-row" role="status">載入資金流向…</div>}><IndustryFlowPage openHeatmap={()=>navigate('heatmap')} openStock={(symbol,date)=>{setQualityDetail({symbol,date,tab:"analysis"});setSymbol(symbol)}}/></React.Suspense>}
  
  {view === 'data' && canManageData && <AdminOnly><DataCenter openPineRun={(rule,run)=>{navigate('pine-notify');setPineRun({rule,run})}} openBacktest={openRun} initialDate={actualSelection.date} openQualityStock={(symbol,date)=>{setQualityDetail({symbol,date});setSymbol(symbol)}} jobKind={jobKind} jobSearch={jobSearch} jobScope={jobScope} onJobScopeChange={v=>{setJobScope(v);setJobKind('');setJobPage(1)}} onJobKindChange={v=>{setJobKind(v);setJobPage(1)}} onJobSearchChange={v=>{setJobSearch(v);setJobPage(1)}} jobsData={jobData} jobPage={jobPage} jobPageSize={jobPageSize} jobState={jobState} onJobStateChange={value => { setJobState(value); setJobPage(1) }} onJobPageChange={setJobPage} onJobPageSizeChange={value => { setJobPageSize(value); setJobPage(1) }} notify={setToast}/></AdminOnly>}
  
  {view === 'data' && !canManageData && <MyTasks key={auth.id} onPineRun={(rule,run)=>{navigate('pine-notify');setPineRun({rule,run})}} jobsData={jobData} page={jobPage} pageSize={jobPageSize} state={jobState} kind={jobKind} search={jobSearch} onState={v=>{setJobState(v);setJobPage(1)}} onKind={v=>{setJobKind(v);setJobPage(1)}} onSearch={v=>{setJobSearch(v);setJobPage(1)}} onPage={setJobPage} onPageSize={v=>{setJobPageSize(v);setJobPage(1)}} onBacktest={openRun}/>}
  {view === 'research' && <Market selection={actualSelection} watchOnly={false} openStock={setSymbol} notify={setToast}/>}
  {view === 'screeners' && <Screeners key={taskTurn} task={openedTask} onTask={()=>setOpenedTask(null)} onMethods={()=>{navigate('notify');setNotifyStart('methods')}} notify={setToast} openStock={(symbol,date,hornLookback)=>{setQualityDetail({symbol,date,tab:"analysis",hornLookback});setSymbol(symbol)}} onStrategy={id=>{sessionStorage.setItem('open-strategy',String(id));navigate('strategies')}}/>}
  {view === 'pine-notify' && <React.Suspense fallback={<div className="loading-row" role="status">載入 Pine 腳本通知…</div>}><PineNotify key={pineRun?'run-'+pineRun.run:'rules'} openRun={pineRun} notify={setToast} openStock={(symbol,date)=>{setQualityDetail({symbol,date,tab:"analysis"});setSymbol(symbol)}}/></React.Suspense>}
  {view === 'notify' && <React.Suspense fallback={<div className="loading-row" role="status">載入通知設定…</div>}><Notifications key={notifyStart} start={notifyStart} onSiteBot={()=>{navigate('notify-admin');setNotifyAdminStart('bot')}} notify={setToast} delivery={notifyDelivery} openTask={openTask} openStock={(symbol,date)=>{setQualityDetail({symbol,date,tab:"analysis"});setSymbol(symbol)}}/></React.Suspense>}
  {view === 'strategies' && <Strategies key={taskTurn} notify={setToast} onRun={openRun} onBatch={openBatch}/>}
  {view === 'backtests' && <Backtests key={taskTurn+':'+listTurn} initialID={runID} initialBatch={batchID} openStock={(symbol,date)=>{setQualityDetail({symbol,date,tab:"analysis"});setSymbol(symbol)}} onStrategy={(id,combos)=>{sessionStorage.setItem('open-strategy',String(id));if(combos)sessionStorage.setItem('open-combos','1');navigate('strategies')}}/>}
  {view === 'reminders' && <PositionReminders openStock={symbol => { setQualityDetail(null); setSymbol(symbol) }} openRun={openRun}/>}
  {view === 'rules' && <Rules data={rules} notify={setToast}/>}
  {view === 'members' && canManageMembers && <AdminOnly><MemberManagement/></AdminOnly>}
  {view === 'notify-admin' && canManageMembers && <AdminOnly><React.Suspense fallback={<div className="loading-row" role="status">載入通知管理…</div>}><NotifyAdmin key={notifyAdminStart} start={notifyAdminStart} notify={setToast} openStock={(symbol,date)=>{setQualityDetail({symbol,date,tab:"analysis"});setSymbol(symbol)}}/></React.Suspense></AdminOnly>}
  {view === 'ai' && aiState.data?.open && <React.Suspense fallback={<div className="loading-row" role="status">載入 AI 連線…</div>}><AIConnections notify={setToast} onCount={()=>void aiState.reload()}/></React.Suspense>}
  {view === 'ai' && aiState.data && !aiState.data.open && <p className="notice" role="status">AI 連線目前只開放給管理員試用。</p>}
  {view === 'ai-admin' && canManageMembers && <AdminOnly><React.Suspense fallback={<div className="loading-row" role="status">載入 AI 管理…</div>}><AIAdmin notify={setToast} waiting={aiState.data?.sites_waiting||0} onChange={()=>void aiState.reload()}/></React.Suspense></AdminOnly>}
  {view === 'margin-levels' && auth.capabilities?.manage_rules && <AdminOnly><MarginRatioSettings notify={setToast}/></AdminOnly>}
  {view === 'settings' && <AdminOnly><Settings notify={setToast}/></AdminOnly>}
</>
  const layers=<>{symbol && isMarketID(symbol) && <MarketData key={symbol} initialID={symbol} onClose={()=>{setSymbol(null);const q=new URLSearchParams(location.search);for(const k of ['market_id','market_date','market_interval','market_session'])q.delete(k);history.replaceState(null,'',location.pathname+'?'+q)}}/>}{symbol && !isMarketID(symbol) && <StockDetail initialHornLookback={qualityDetail?.symbol===symbol?qualityDetail.hornLookback:undefined} latestDate={latestFormal} initialTab={qualityDetail?.symbol===symbol?(qualityDetail.tab||"gaps"):"analysis"} initialIntraday={view === 'realtime' || view === 'heatmap'} session={marketSession.data} onSelect={setSymbol} symbol={symbol} selection={qualityDetail?.symbol===symbol?{...actualSelection,date:qualityDetail.date,dateMode:"fixed"}:actualSelection} onClose={() => {setSymbol(null);setQualityDetail(null);history.replaceState(null,'',location.pathname)}}/>}
  {toast && <div className="toast" role="status"><Icon name="info"/>{view==='settings'?toast:publicText(toast)}<button className="icon-button" onClick={() => setToast('')}><Icon name="close" size={14}/></button></div>}{passkeyReminder&&<PasskeyReminder notify={setToast} onClose={()=>setPasskeyReminder(false)}/>}{accountOpen&&<AccountDrawer key={accountTab} start={accountTab} onClose={()=>setAccountOpen(false)} onAuth={onAuth} onSignedOut={()=>{setAccountOpen(false);setAuth(null);setSetup(false);setToast('密碼已更新，請重新登入')}}/>}</>
  if (phone) return <AuthContext.Provider value={auth}><PhoneShell mode={phone} title={navs.find(n=>n[0]===view)?.[2]||''} about={about} view={view} groups={visibleNavGroups} badges={menuBadges} unread={notifyToday.data?.unread||0} icon={(name,size)=><Icon name={name} size={size}/>} navigate={openMenu} back={navigate} user={{name:auth.display_name||auth.username,letter:auth.username.slice(0,1).toUpperCase(),role:memberRoles[auth.role]||'會員'}} onAccount={openAccount} logout={logout}
    job={activeJob?{label:labels[activeJob.kind],running:activeJob.state==='running',part:activeJob.total?activeJob.done/activeJob.total:null,open:()=>{setJobState('');setJobPage(1);navigate('data')}}:undefined}
    onBell={()=>{setNotifyHistory(open=>!open);void notifyToday.reload()}} bellOpen={notifyHistory}
    day={['overview','market','watch','research'].includes(view)?{date:actualSelection.date,fixed:selection.dateMode==='fixed',latest:()=>setSelection({...selection,date:'',dateMode:'latest'})}:undefined}
    actions={<>{dateChoice}{['overview','market','watch'].includes(view)&&ruleChoice}{['strategies','backtests'].includes(view)&&<StrategyModulesButton/>}<ManualLink view={view}/></>}>{page}</PhoneShell><React.Suspense fallback={null}>{notices}{layers}</React.Suspense></AuthContext.Provider>
  return <AuthContext.Provider value={auth}><div className="app"><Sidebar key={auth.id} userID={auth.id} username={auth.username} displayName={auth.display_name} role={memberRoles[auth.role]||'會員'} groups={visibleNavGroups} view={view} activeJob={!!activeJob} badges={menuBadges} logo={<Logo/>} icon={name=><Icon name={name}/>} navigate={openMenu} logout={logout} onAccount={openAccount}/><div className="workspace"><header className="topbar"><div className="breadcrumbs">{visibleNavGroups.find(group=>group.items.some(item=>item.id===view))?.label} <span>/</span> <b>{navs.find(n => n[0] === view)?.[2]}</b></div><div className="topbar-right">{activeJob && <button className="sync-pill" onClick={() => { setJobState(''); setJobPage(1); navigate('data') }}><span className={activeJob.state === 'running' ? 'spinner tiny' : 'live-dot'}/>{labels[activeJob.kind]} <span>{activeJob.total ? Math.round(activeJob.done / activeJob.total * 100) + '%' : '準備中'}</span></button>}<ThemeSwitch/><button type="button" className="icon-button notify-bell" aria-label={notifyToday.data?.unread ? `通知歷史，${notifyToday.data.unread} 則未讀` : '通知歷史'} title="通知歷史" aria-expanded={notifyHistory} aria-controls="notify-drawer" onClick={() => { setNotifyHistory(open => !open); void notifyToday.reload() }}><Icon name="speaker" size={18}/>{!!notifyToday.data?.unread && <span className="notify-bell-count" aria-hidden>{notifyToday.data.unread > 99 ? '99+' : notifyToday.data.unread}</span>}</button></div></header>{notices}<main><div className="page-heading"><div><div className="section-kicker">AFTER HOURS / TAIWAN</div><h1>{navs.find(n => n[0] === view)?.[2]}</h1><p>{about}</p></div>{['strategies', 'backtests'].includes(view) ? <div className="page-actions"><StrategyModulesButton/><ManualLink view={view}/></div> : <ManualLink view={view}/>}{dateChoice}</div>{['overview', 'market', 'watch'].includes(view) && <div className="context-row"><span className="small-note">系統籌碼算法</span>{ruleChoice}<span className="context-note">未還原價格 · 台北時間</span></div>}{page}
  <footer className="page-footer"><span>暮盤 · 台股盤後研究</span><AdminOnly><span>資料狀態與來源隨每次更新記錄</span></AdminOnly></footer></main></div>{layers}</div></AuthContext.Provider>
}
function Overview({ data, error, loading, selection, openStock, navigate, notify }: { data: any; error: string; loading: boolean; selection: Selection; openStock: (s: string) => void; navigate: (v: string) => void; notify: (s: string) => void }) {
  const canManage = useManageData()
  const stats = data?.stats || {}, groups = data?.signals || []
  const count = (key: string, value: string) => groups.filter((g: Row) => g[key] === value).reduce((sum: number, g: Row) => sum + Number(g.count), 0)
  const available = count('status', 'complete') + count('status', 'partial'), launches = count('signal', 'launch'), holds = count('signal', 'hold')
  const counts = ['launch', 'hold', 'improve', 'bearish'].map(key => ({ key, value: count('signal', key) }))
  const published = groups.reduce((sum:number,g:Row)=>sum+Number(g.count),0)
  const updatedAt = groups.map((g:Row)=>g.updated_at).filter(Boolean).sort().at(-1)
  const max = Math.max(1, ...counts.map(c => c.value))
  const phone=usePhone(), listing=<p className="small-note" aria-label="掛牌統計說明">掛牌狀態截至 {dateText(stats.listing_date)}，不隨行情日期切換。資料庫共 {fmt(stats.instruments ?? 0)} 檔（含歷史）{stats.upcoming_instruments > 0 ? `，另含待掛牌 ${fmt(stats.upcoming_instruments)} 檔` : ''}。{stats.listing_audit ? <>最近官方核對：{dateText(stats.listing_audit.as_of)}，當時共 {fmt(stats.listing_audit.total)} 檔。<a href="https://isin.twse.com.tw/isin/C_public.jsp?strMode=2" target="_blank" rel="noreferrer">官方名單</a>・<a href="https://info.tpex.org.tw/ETF/zh/selection-list.html" target="_blank" rel="noreferrer">櫃買 ETF</a></> : '尚未完成官方名單核對。'} 每日台北時間 06:00 自動核對；未開機時於啟動後補核對。{stats.listing_sync?.state === 'failed' && <span> 本次來源核對失敗，保留前次結果，30 分鐘後重試。</span>}{stats.listing_sync?.state === 'running' && <span> 官方核對進行中。</span>}{stats.listing_audit?.pending_count > 0 && <span> {fmt(stats.listing_audit.pending_count)} 檔狀態待官方證據確認，暫保留原狀態。</span>}</p>
  return <><ClosureLine onOpen={() => navigate('calendar')}/><Notice error={error}/><div className="metrics-grid listing-metrics">{[
    { label: '目前掛牌', value: stats.current_instruments, note: '普通股（含創新板）・興櫃・ETF', icon: 'grid', cls: '' },
    { label: '歷史標的', value: stats.historical_instruments, note: '已終止掛牌，歷史資料完整保留', icon: 'database', cls: '' },
    { label: '當日行情', value: stats.prices_today, note: '已取得價格與成交資料', icon: 'database', cls: '' },
    { label: '可判定標的', value: available, note: '至少一套 SOP 可完整判定', icon: 'check', cls: 'teal' },
    { label: '閃電發動點', value: launches, note: '符合目前版本的發動條件', icon: 'bolt', cls: 'amber' }
  ].map(m => <div className={'metric-card ' + m.cls} key={m.label}><div className="metric-top"><span>{m.label}</span><Icon name={m.icon}/></div><div className="metric-value">{loading && !data ? '…' : fmt(m.value ?? 0)}<small>檔</small></div><div className="metric-note">{m.note}</div></div>)}</div>
  <p className="small-note" aria-label="當日分析進度">{dateText(data?.date)} 已更新 {fmt(published)} 檔，其中 {fmt(count('status','partial'))} 檔部分可判定{updatedAt && <> · 最後更新 {timeText(updatedAt)}</>}</p>
  <AdminOnly>{phone?<details className="phone-note"><summary>掛牌統計說明</summary>{listing}</details>:listing}</AdminOnly>
  {/* Closed at first (user, 2026-12-20); its heading sums it up. */}
  <Accordion title="籌碼訊號分布與資料進度" summary={loading && !data ? '讀取中…' : counts.map(c => `${labels[c.key]} ${fmt(c.value)}`).join(' · ') + ` · 行情 ${fmt(stats.prices_today ?? 0)} 檔`}>
  <div className="dashboard-grid"><section className="panel signal-panel"><div className="panel-header"><div><h2>籌碼訊號分布</h2><p>{dateText(selection.date)} · 依公式優先順序判定</p></div><span className="quiet-label">SOP SIGNALS</span></div><div className="signal-bars">{counts.map(c => <button className="signal-bar-row" key={c.key} onClick={() => navigate('market')}><span className={'signal-dot ' + c.key}/><span>{labels[c.key]}</span><div className="bar-track"><div className={'bar-fill ' + c.key} style={{ width: c.value ? Math.max(3, c.value / max * 100) + '%' : '0%' }}/></div><strong>{fmt(c.value)}</strong></button>)}</div><div className="panel-bottom"><span>無訊號 <b>{fmt(count('signal', 'none'))}</b></span><span>資料不足 <b>{fmt(count('signal', 'insufficient'))}</b></span><span>續抱 <b>{fmt(holds)}</b></span></div></section><section className="panel coverage-panel"><div className="panel-header"><div><h2>資料進度</h2><p>來源尚未發布時，保留缺口</p></div><Icon name="database"/></div><div className="coverage-lines">{[['行情', stats.prices_today], ['法人買賣', stats.institution_today], ['主力資料', stats.broker_today]].map(([name, value]) => <div key={name as string}><div><span>{name}</span><b>{fmt(value ?? 0)}<small> 檔</small></b></div><div className="thin-track"><i style={{ width: (stats.prices_today ? Math.min(100, Number(value) / stats.prices_today * 100) : 0) + '%' }}/></div></div>)}</div><button className="text-button" onClick={() => navigate('data')}>{canManage ? '查看資料與匯入工作' : '查看我的任務'}<Icon name="arrow" size={16}/></button></section></div>
  </Accordion>
  {/* 盤後總覽's news above 市場觀察 (user, 2026-12-20). */}
  <React.Suspense fallback={null}><MarketNews openStock={openStock}/></React.Suspense>
  <section className="panel"><div className="panel-header"><div><h2>市場觀察</h2><p>點選股票查看 K 線、籌碼與判定依據</p></div><button className="text-button" onClick={() => navigate('market')}>進入市場篩選<Icon name="arrow" size={16}/></button></div><Market selection={selection} compact openStock={openStock} notify={notify}/></section>
  {stats.instruments > 0 && !available && <div className="notice"><Icon name="info"/><span>目前可先查看行情。完整 SOP 需要主力資料；請在設定確認具主力權限的資料來源金鑰。</span><button className="text-button" onClick={() => navigate('settings')}>資料來源設定<Icon name="arrow" size={14}/></button></div>}</>
}
// The market list's columns after the stock column (see market-columns.ts):
// each one's header and cell. The foreign five-day buying over the capital is
// a fraction; the weekly change of the 400- and 1,000-lot holders is in
// percentage points, as the screening fields of the same names on the list's
// date. 外投本比 is the foreign investors' and trusts' buying over the capital
// for four periods, each with its place among the listed stocks of both
// exchanges.
type ValuationColumn = 'val_discount' | 'val_river' | 'val_growth' | 'val_target' | 'val_roe'
type MarketSort = '' | 'close' | 'change' | 'trust5' | 'main5' | 'foreign5' | 'holder400' | 'holder1000' | 'ft1' | 'ft5' | 'ft10' | 'ft20' | ValuationColumn
const marketColumnSorts: MarketSort[] = ['foreign5', 'holder400', 'holder1000']
const marketSortable = new Set<string>(['close', 'change', 'trust5', 'main5', 'foreign5', 'holder400', 'holder1000', 'ft1', 'ft5', 'ft10', 'ft20',
  'val_discount', 'val_river', 'val_growth', 'val_target', 'val_roe'])
const foreignTrustPeriod = (key: MarketColumnKey) => ({ft1: 1, ft5: 5, ft10: 10, ft20: 20} as Record<string, number>)[key]
const marketColumnTitles: Partial<Record<MarketColumnKey, string>> = {
  foreign5: '外資（含外資自營）近 5 日淨買超，以整張累計占股本',
  holder400: '400 張以上大戶持股比例本週與上週的差，單位為百分點',
  holder1000: '1,000 張以上大戶持股比例本週與上週的差，單位為百分點',
  val_discount: '收盤價比個股頁「估值」的中性合理價低多少；負數是高於。模型估算，不是投資建議',
  val_river: '目前預估本益比在近五年的位置：0% 是五年最低，100% 是最高',
  val_growth: '未來四季預估每股盈餘和近四季相比',
  val_target: '最近一次法人目標價中位數和 90 天前相比；約兩百檔有資料',
  val_roe: '近四季歸屬母公司淨利 ÷ 平均股東權益',
  ...Object.fromEntries([1, 5, 10, 20].map(n => ['ft' + n, `外資（含外資自營）＋投信近 ${n} 日買超張數 ÷ 發行張數，每日買賣各取整張；小字是在全部上市、上櫃股票中的名次`])),
}
function ForeignTrustCell({ item, n }: { item: Row; n: number }) {
  const ratio = item['ft_ratio' + n], rank = item['ft_rank' + n], lots = item['ft_lots' + n]
  return <td className={'num foreign-trust-cell ' + (typeof ratio !== 'number' ? 'muted' : ratio > 0 ? 'up-soft' : ratio < 0 ? 'down-soft' : 'muted')}
    title={lots == null ? undefined : `外資＋投信近 ${n} 日買賣超 ${fmt(lots)} 張`}>
    {pct(ratio)}{rank != null && <small className={rank <= 15 ? 'top' : undefined}>第 {fmt(rank)} 名</small>}</td>
}
function ValuationCell({ item, column }: { item: Row; column: ValuationColumn }) {
  const v = item[column]
  // A change has a direction; a place or a level does not.
  const tone = typeof v !== 'number' ? 'muted' : column !== 'val_growth' && column !== 'val_target' || v === 0 ? '' : v > 0 ? 'up-soft' : 'down-soft'
  return <td className={'num ' + tone}>{pct(v)}</td>
}
function MarketColumnCell({ item, column }: { item: Row; column: 'foreign5' | 'holder400' | 'holder1000' }) {
  const tone = (v: unknown) => typeof v !== 'number' ? 'muted' : v > 0 ? 'up-soft' : v < 0 ? 'down-soft' : 'muted'
  const points = (v: unknown) => typeof v !== 'number' ? '—' : (v > 0 ? '+' : '') + fmt(v, 2) + '%'
  const c = item.market_columns || {}
  if (column === 'foreign5') return <td className={'num ' + tone(c.foreign_whole_capital5)}>{pct(c.foreign_whole_capital5)}</td>
  const v = column === 'holder400' ? c.large_holder_change400 : c.large_holder_change1000
  return <td className={'num ' + tone(v)}>{points(v)}</td>
}
/** The cells of the table above, as a phone's card says them. */
function marketFact(item: Row, key: MarketColumnKey): Fact {
  const label = marketColumnLabels[key], side = (v: unknown) => typeof v !== 'number' || !v ? 'muted' : v > 0 ? 'up-soft' : 'down-soft', c = item.market_columns || {}
  const points = (v: unknown) => typeof v !== 'number' ? '—' : (v > 0 ? '+' : '') + fmt(v, 2) + '%'
  const period = foreignTrustPeriod(key)
  if (period) return { label, value: pct(item['ft_ratio' + period]), tone: side(item['ft_ratio' + period]), note: item['ft_rank' + period] == null ? undefined : `第 ${fmt(item['ft_rank' + period])} 名` }
  switch (key) {
    case 'trust5': return { label, value: pct(item.metrics?.e), tone: side(item.metrics?.e) }
    case 'main5': return { label, value: pct(item.metrics?.g), tone: side(item.metrics?.g) }
    case 'foreign5': return { label, value: pct(c.foreign_whole_capital5), tone: side(c.foreign_whole_capital5) }
    case 'holder400': return { label, value: points(c.large_holder_change400), tone: side(c.large_holder_change400) }
    case 'holder1000': return { label, value: points(c.large_holder_change1000), tone: side(c.large_holder_change1000) }
    case 'signal': return { label, value: <Badge value={item.list_signal}/> }
    case 'direction': return { label, value: <Badge value={item.direction} text={directionLabel(item.direction)}/> }
    case 'percent_direction': return { label, value: <Badge value={item.percent_direction?.direction ?? 'insufficient'} text={directionLabel(item.percent_direction?.direction ?? 'insufficient')}/> }
    default: return { label, value: pct(item[key]), tone: key === 'val_growth' || key === 'val_target' ? side(item[key]) : undefined }
  }
}
function SortHeader({ id, label, title, sort, dir, onSort }: { id: MarketSort; label: string; title?: string; sort: MarketSort; dir: 'asc' | 'desc'; onSort: (id: MarketSort) => void }) {
  const active = sort === id
  return <th className="num" title={title} aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
    <button type="button" className={'sort-header' + (active ? ' active' : '')} onClick={() => onSort(id)}>
      {label}<span aria-hidden="true">{active ? (dir === 'asc' ? '▲' : '▼') : '↕'}</span></button></th>
}
function MarketExport({ params }: { params: URLSearchParams }) {
  const [busy, setBusy] = useState(''), [error, setError] = useState('')
  const download = async (format: string) => {
    setBusy(format); setError('')
    try {
      const query = new URLSearchParams(params)
      query.delete('page'); query.delete('page_size'); query.set('format', format)
      const response = await fetch('/api/v1/instruments/export?' + query)
      if (!response.ok) {
        if (response.status === 401) window.dispatchEvent(new Event('session-expired'))
        const body = await response.json().catch(() => ({}))
        throw new Error(body.error || '匯出失敗，請再試一次')
      }
      const file = URL.createObjectURL(await response.blob())
      const link = document.createElement('a'); link.href = file
      link.download = response.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1] || 'market.' + format
      link.click(); window.setTimeout(() => URL.revokeObjectURL(file), 1000)
    } catch (e) { setError(publicText((e as Error).message)) }
    finally { setBusy('') }
  }
  return <div className="market-export" role="group" aria-label="匯出目前篩選的全部股票">
    <span>匯出</span>
    {[['xlsx', 'Excel'], ['csv', 'CSV'], ['json', 'JSON']].map(([format, label]) =>
      <button key={format} type="button" disabled={!!busy} onClick={() => void download(format)}>{busy === format ? '匯出中…' : label}</button>)}
    {error && <span className="notice error" role="alert">{error}</span>}
  </div>
}
function Market({ selection, watchOnly = false, compact = false, openStock, notify }: { selection: Selection; watchOnly?: boolean; compact?: boolean; openStock: (s: string) => void; notify: (s: string) => void }) {
  const [capitalTiers,setCapitalTiers]=useState<string[]>([]),[capitalOrder,setCapitalOrder]=useState('')
  const layout=useMarketColumns(!compact),[columnsOpen,setColumnsOpen]=useState(false)
  const shown=compact?compactMarketColumns:visibleMarketColumns(layout.columns)
  const [sort,setSort]=useState<MarketSort>(''),[sortDir,setSortDir]=useState<'asc'|'desc'>('desc')
  const [importOpen,setImportOpen]=useState(false),[watchSymbol,setWatchSymbol]=useState(''),[group,setGroup]=useState('')
  const [selectedDirection, setSelectedDirection] = useState<SelectedDirection | null>(null)
  const [listing,setListing]=useState(watchOnly?'':'current')
  const phone=usePhone(),[listView,setListView]=useListView(watchOnly?'watch':'market')
  const groups=useData(watchOnly?'/watchlist-groups':null)
  const [search, setSearch] = useState(''), [debounced, setDebounced] = useState(''), [market, setMarket] = useState(''), [signal, setSignal] = useState(''), [direction, setDirection] = useState(''), [page, setPage] = useState(1)
  useEffect(() => { const t = setTimeout(() => { setDebounced(search); setPage(1) }, 250); return () => clearTimeout(t) }, [search])
  useEffect(() => { setPage(1) }, [selection.date,  selection.rule, market, signal, direction, listing])
  const params = new URLSearchParams({ ...Object.fromEntries(new URLSearchParams(query(selection))), q: debounced, market, signal, direction, listing, page: String(page), page_size: compact ? '8' : '50', watch: String(watchOnly),group_id:watchOnly?group:'' })
  for(const tier of capitalTiers) params.append('capital_tier',tier)
  if(capitalOrder) params.set('capital_order',capitalOrder)
  if(sort){params.set('sort',sort);params.set('sort_dir',sortDir)}
  const onSort=(id:MarketSort)=>{
    if(sort!==id){setSort(id);setSortDir('desc')}
    else if(sortDir==='desc')setSortDir('asc')
    else setSort('')
    setCapitalOrder('');setPage(1)
  }
  // A hidden column no longer orders the list.
  const changeColumns=(next:MarketColumnSetting[])=>{
    layout.save(next)
    if(sort&&!visibleMarketColumns(next).includes(sort as MarketColumnKey)){setSort('');setPage(1)}
  }
  const sortHeader=(id:MarketSort,label:string,title?:string)=>compact?<th className="num" title={title}>{label}</th>:<SortHeader id={id} label={label} title={title} sort={sort} dir={sortDir} onSort={onSort}/>
  const columnHeader=(key:MarketColumnKey)=>marketSortable.has(key)?sortHeader(key as MarketSort,marketColumnLabels[key],marketColumnTitles[key]):<th>{marketColumnLabels[key]}</th>
  const { data, error, loading, reload } = useData('/instruments?' + params, 20000)
  function watch(e: React.MouseEvent, item: Row) { e.stopPropagation();setWatchSymbol(item.symbol) }
  function directionCell(item: Row, column: DirectionColumn) {
    const value = column === '%短線方向' ? item.percent_direction?.direction ?? 'insufficient' : item.direction
    const label = directionLabel(value)
    if (compact && column === '短線方向') return <td><Badge value={value} text={label}/></td>
    return <td><button type="button" className={'badge direction-trigger ' + value} aria-haspopup="dialog"
      aria-label={item.name + '（' + item.symbol + '）' + column + '：' + label}
      onClick={e => {
        e.stopPropagation()
        setSelectedDirection({column, stock:item, date:data.date, ruleID:data.rule_id, trigger:e.currentTarget})
      }}>{label}</button></td>
  }
  function columnCell(item: Row, key: MarketColumnKey) {
    switch (key) {
      case 'market': return <td><span className="market-label">{item.kind === 'etf' ? 'ETF' : labels[item.market]}</span></td>
      case 'close': return <td className="num price">{fmt(item.close, 2)}</td>
      case 'change': return <td className={'num ' + (item.change > 0 ? 'up' : item.change < 0 ? 'down' : 'muted')}>{item.change > 0 ? '+' : ''}{fmt(item.change, 2)}</td>
      case 'trust5': return <td className={'num ' + ((item.metrics?.e ?? 0) > 0 ? 'up-soft' : 'muted')}>{pct(item.metrics?.e)}</td>
      case 'main5': return <td className={'num ' + ((item.metrics?.g ?? 0) > 0 ? 'up-soft' : 'muted')}>{pct(item.metrics?.g)}</td>
      case 'foreign5': case 'holder400': case 'holder1000': return <MarketColumnCell item={item} column={key}/>
      case 'val_discount': case 'val_river': case 'val_growth': case 'val_target': case 'val_roe': return <ValuationCell item={item} column={key}/>
      case 'signal': return <td><Badge value={item.list_signal}/></td>
      case 'direction': return directionCell(item, '短線方向')
      case 'percent_direction': return directionCell(item, '%短線方向')
      default: return <ForeignTrustCell item={item} n={foreignTrustPeriod(key)}/>
    }
  }
  const ftShown=shown.filter(key=>foreignTrustPeriod(key))
  if (phone) {
    const facts=(item:Row):Fact[]=>shown.filter(key=>!['market','close','change'].includes(key)).slice(0,3).map(key=>marketFact(item,key))
    const changed=(item:Row)=>{const before=item.close-item.change,rate=before>0?item.change/before*100:null;return item.change==null?'—':(item.change>0?'+':'')+fmt(item.change,2)+(rate==null?'':`（${rate>0?'+':''}${fmt(rate,2)}%）`)}
    const set=[capitalTiers.length>0,!!capitalOrder||!!sort,listing!==(watchOnly?'':'current'),!!market,!!signal,!!direction].filter(Boolean).length
    const reset=()=>{setCapitalTiers([]);setCapitalOrder('');setSort('');setListing(watchOnly?'':'current');setMarket('');setSignal('');setDirection('');setPage(1)}
    return <div className="market phone-market">{selectedDirection && <DirectionDialog selection={selectedDirection} onClose={() => setSelectedDirection(null)}/>}{watchSymbol&&<WatchGroupPicker symbol={watchSymbol} onClose={()=>setWatchSymbol('')} onChanged={()=>{reload();groups.reload()}}/>}{importOpen&&<WatchlistImport onClose={()=>setImportOpen(false)} onImported={()=>{reload();groups.reload()}}/>}{columnsOpen&&<MarketColumnPicker columns={layout.columns} onChange={changeColumns} onClose={()=>setColumnsOpen(false)}/>}
      {watchOnly&&<div className="phone-scroll phone-groups"><div className="watch-group-tabs"><button className={!group?'selected':''} onClick={()=>{setGroup('');setPage(1)}}>全部自選</button>{groups.data?.items?.map((g:Row)=><button className={group===String(g.id)?'selected':''} key={g.id} onClick={()=>{setGroup(String(g.id));setPage(1)}}>{g.name} · {g.count}</button>)}</div></div>}
      {!compact&&<PhoneFind search={search} onSearch={setSearch} count={set} onReset={reset} view={listView} onView={setListView} filters={<>
        <label>排序<select aria-label="排序欄位" value={capitalOrder?'capital:'+capitalOrder:sort?sort+':'+sortDir:''} onChange={e=>{const [id,dir]=e.target.value.split(':');if(id==='capital'){setCapitalOrder(dir);setSort('')}else{setCapitalOrder('');setSort(id as MarketSort);setSortDir(dir==='asc'?'asc':'desc')}setPage(1)}}><option value="">預設</option>{shown.filter(key=>marketSortable.has(key)).flatMap(key=>[<option key={key+'d'} value={key+':desc'}>{marketColumnLabels[key]}，由大到小</option>,<option key={key+'a'} value={key+':asc'}>{marketColumnLabels[key]}，由小到大</option>])}<option value="capital:desc">股本，由大到小</option><option value="capital:asc">股本，由小到大</option></select></label>
        <label>市場<select aria-label="市場" value={market} onChange={e => setMarket(e.target.value)}><option value="">全部市場</option>{['twse', 'tpex', 'emerging', 'etf'].map(x => <option key={x} value={x}>{labels[x]}</option>)}</select></label><label>訊號<select aria-label="訊號" value={signal} onChange={e => setSignal(e.target.value)}><option value="">全部訊號</option>{['launch', 'hold', 'improve', 'bearish', 'none', 'insufficient'].map(x => <option key={x} value={x}>{labels[x]}</option>)}</select></label><label>短線方向<select aria-label="方向" value={direction} onChange={e => setDirection(e.target.value)}><option value="">全部方向</option><option value="bullish">偏多</option><option value="bearish">偏空</option><option value="neutral">無方向</option></select></label><label>掛牌狀態<select aria-label="掛牌狀態" value={listing} onChange={e => setListing(e.target.value)}><option value="current">目前掛牌</option><option value="historical">歷史標的</option><option value="upcoming">待掛牌</option><option value="">全部（含歷史）</option></select></label><CapitalFilter value={capitalTiers} onChange={tiers=>{setCapitalTiers(tiers);setPage(1)}}/>
        <div className="phone-filter"><span>顯示哪些數字（卡片放前 3 個，表格全部）</span><button type="button" aria-haspopup="dialog" onClick={()=>setColumnsOpen(true)}>欄位設定・{shown.length+1}／{layout.columns.length+1}</button></div>
        <MarketExport params={params}/></>}/>}
      {!compact&&ftShown.length>0&&!!data?.items?.length&&data.items.every((item:Row)=>ftShown.every(key=>item['ft_ratio'+foreignTrustPeriod(key)]==null))&&<p className="small-note market-column-note" role="status">這一頁的標的在這一天沒有外投本比：ETF 與興櫃不計；當日的法人買賣資料約 17 時後到齊，之前可改看前一交易日。</p>}<Notice error={error}/>
      {loading && !data ? <div className="loading-row"><span className="spinner"/>{marketColumnSorts.includes(sort)?'依外資／大戶欄位排序：首次需計算全部股票，約需 1 分鐘':'讀取市場資料'}</div> : !data?.items?.length ? <Empty title={watchOnly ? '建立你的觀察名單' : '尚無符合條件的標的'} text={watchOnly ? '可貼上 Excel 清單批次加入，或在市場篩選中點選星號。' : '初次匯入正在建立標的清單；也可以調整篩選條件。'}/> : <>
        {compact||listView==='cards'?<div className="stock-cards">{data.items.map((item:Row)=><StockCard key={item.symbol} symbol={item.symbol} name={item.name} note={<>{item.kind==='etf'?'ETF':labels[item.market]}{item.list_signal&&!['none','insufficient'].includes(item.list_signal)&&<Badge value={item.list_signal}/>}</>} price={fmt(item.close,2)} change={changed(item)} tone={item.change>0?'up':item.change<0?'down':'muted'} facts={compact?[]:facts(item)} onOpen={()=>openStock(item.symbol)} star={{on:!!item.watched,press:()=>setWatchSymbol(item.symbol)}}/>)}</div>:<div className="table-scroll" id={compact?undefined:'market-table'}><table className="stock-table"><thead><tr><th className="stock-col">股票</th>{shown.map(key=><React.Fragment key={key}>{columnHeader(key)}</React.Fragment>)}<th/></tr></thead><tbody>{data.items.map((item: Row) => <tr key={item.symbol} onClick={() => openStock(item.symbol)} tabIndex={0} onKeyDown={e => { if (e.key === 'Enter' && e.target === e.currentTarget) openStock(item.symbol) }}><td className="stock-cell"><div className="stock-cell-inner"><button aria-label={(item.watched ? '管理自選群組 ' : '加入自選 ') + item.symbol} className={'star-button ' + (item.watched ? 'is-starred' : '')} onClick={e => watch(e, item)}><Icon name="star" size={16}/></button><div><div className="stock-name">{item.name}</div><span className="stock-code">{item.symbol}</span>{!compact&&<CapitalValue row={item}/>}</div></div></td>{shown.map(key=><React.Fragment key={key}>{columnCell(item,key)}</React.Fragment>)}<td className="row-arrow"><Icon name="arrow" size={15}/></td></tr>)}</tbody></table></div>}
        {!compact && <div className="pagination"><span>共 {fmt(data.total)} 檔 · 第 {page} 頁</span><div><button disabled={page <= 1} onClick={() => setPage(page - 1)}>上一頁</button><button disabled={page * 50 >= data.total} onClick={() => setPage(page + 1)}>下一頁</button></div></div>}</>}
      {watchOnly&&<div className="phone-watch-tools"><button type="button" onClick={()=>setImportOpen(true)}>批次加入</button><WatchGroupManager items={groups.data?.items||[]} onChanged={()=>{groups.reload();reload();setGroup('')}}/></div>}
    </div>
  }
  return <div className={compact ? 'market compact' : 'market panel'}>{selectedDirection && <DirectionDialog selection={selectedDirection} onClose={() => setSelectedDirection(null)}/>}{watchSymbol&&<WatchGroupPicker symbol={watchSymbol} onClose={()=>setWatchSymbol('')} onChanged={()=>{reload();groups.reload()}}/>}{watchOnly&&<><div className="watch-group-tabs"><button className={!group?'selected':''} onClick={()=>{setGroup('');setPage(1)}}>全部自選</button>{groups.data?.items?.map((g:Row)=><button className={group===String(g.id)?'selected':''} key={g.id} onClick={()=>{setGroup(String(g.id));setPage(1)}}>{g.name} · {g.count}</button>)}</div><WatchGroupManager items={groups.data?.items||[]} onChanged={()=>{groups.reload();reload();setGroup('')}}/></>}{importOpen&&<WatchlistImport onClose={()=>setImportOpen(false)} onImported={()=>{reload();groups.reload()}}/>}
{!compact && <div className="filter-bar">{watchOnly&&<button className="primary" onClick={()=>setImportOpen(true)}>批次加入</button>}<div className="search"><Icon name="search"/><input aria-label="搜尋股票" placeholder="搜尋代號或名稱…" value={search} onChange={e => setSearch(e.target.value)}/></div><CapitalFilter value={capitalTiers} onChange={tiers=>{setCapitalTiers(tiers);setPage(1)}}/><select aria-label="股本排序" value={capitalOrder} onChange={e=>{setCapitalOrder(e.target.value);setSort('');setPage(1)}}><option value="">預設排序</option><option value="desc">股本由大到小</option><option value="asc">股本由小到大</option></select><select aria-label="掛牌狀態" value={listing} onChange={e => setListing(e.target.value)}><option value="current">目前掛牌</option><option value="historical">歷史標的</option><option value="upcoming">待掛牌</option><option value="">全部（含歷史）</option></select><select aria-label="市場" value={market} onChange={e => setMarket(e.target.value)}><option value="">全部市場</option>{['twse', 'tpex', 'emerging', 'etf'].map(x => <option key={x} value={x}>{labels[x]}</option>)}</select><select aria-label="訊號" value={signal} onChange={e => setSignal(e.target.value)}><option value="">全部訊號</option>{['launch', 'hold', 'improve', 'bearish', 'none', 'insufficient'].map(x => <option key={x} value={x}>{labels[x]}</option>)}</select><select aria-label="方向" value={direction} onChange={e => setDirection(e.target.value)}><option value="">全部方向</option><option value="bullish">偏多</option><option value="bearish">偏空</option><option value="neutral">無方向</option></select><button className="icon-button subtle" onClick={reload} title="更新"><Icon name="refresh"/></button><MarketExport params={params}/></div>}{!compact&&<div className="market-column-bar"><button type="button" className="market-column-button" aria-haspopup="dialog" onClick={()=>setColumnsOpen(true)}>欄位設定</button><span className="small-note">顯示 {shown.length+1}／{layout.columns.length+1} 欄</span>{layout.error&&<span className="small-note market-column-error" role="alert">{layout.error}</span>}</div>}{columnsOpen&&<MarketColumnPicker columns={layout.columns} onChange={changeColumns} onClose={()=>setColumnsOpen(false)}/>}{!compact&&ftShown.length>0&&!!data?.items?.length&&data.items.every((item:Row)=>ftShown.every(key=>item['ft_ratio'+foreignTrustPeriod(key)]==null))&&<p className="small-note market-column-note" role="status">這一頁的標的在這一天沒有外投本比：ETF 與興櫃不計；當日的法人買賣資料約 17 時後到齊，之前可改看前一交易日。</p>}<Notice error={error}/>{loading && !data ? <div className="loading-row"><span className="spinner"/>{marketColumnSorts.includes(sort)?'依外資／大戶欄位排序：首次需計算全部股票，約需 1 分鐘':'讀取市場資料'}</div> : !data?.items?.length ? <Empty title={watchOnly ? '建立你的觀察名單' : '尚無符合條件的標的'} text={watchOnly ? '可貼上 Excel 清單批次加入，或在市場篩選中點選星號。' : '初次匯入正在建立標的清單；也可以調整篩選條件。'}/> : <><div className="table-scroll" id={compact?undefined:'market-table'}><table className="stock-table"><thead><tr><th className="stock-col">股票</th>{shown.map(key=><React.Fragment key={key}>{columnHeader(key)}</React.Fragment>)}<th/></tr></thead><tbody>{data.items.map((item: Row) => <tr key={item.symbol} onClick={() => openStock(item.symbol)} tabIndex={0} onKeyDown={e => { if (e.key === 'Enter' && e.target === e.currentTarget) openStock(item.symbol) }}><td className="stock-cell"><div className="stock-cell-inner"><button aria-label={(item.watched ? '管理自選群組 ' : '加入自選 ') + item.symbol} className={'star-button ' + (item.watched ? 'is-starred' : '')} onClick={e => watch(e, item)}><Icon name="star" size={16}/></button><div><div className="stock-name">{item.name}</div><span className="stock-code">{item.symbol}</span>{!compact&&<CapitalValue row={item}/>}</div></div></td>{shown.map(key=><React.Fragment key={key}>{columnCell(item,key)}</React.Fragment>)}<td className="row-arrow"><Icon name="arrow" size={15}/></td></tr>)}</tbody></table></div>{!compact && <div className="pagination"><span>共 {fmt(data.total)} 檔 · 第 {page} 頁</span><div><button disabled={page <= 1} onClick={() => setPage(page - 1)}>上一頁</button><button disabled={page * 50 >= data.total} onClick={() => setPage(page + 1)}>下一頁</button></div></div>}</>}</div>
}
function StockDetail({ symbol, initialHornLookback, latestDate, selection: initialSelection, onSelect, onClose, initialIntraday = false, session, initialTab = "analysis" }: { onSelect:(symbol:string)=>void;symbol: string; latestDate?: string; selection: Selection; onClose: () => void; initialIntraday?: boolean; session?: MarketSession|null; initialTab?: string; initialHornLookback?:60|120 }) {
  useEffect(()=>{setSelection(old=>initialSelection.dateMode==='fixed'?initialSelection:{...old,rule:initialSelection.rule})},[initialSelection.date,initialSelection.dateMode,initialSelection.rule])
  const phone=usePhone()
  const canTrack=useManageData()
  useEffect(()=>{if(canTrack)post('/instruments/'+symbol+'/research-interest').catch(()=>{})},[symbol,canTrack])
  const [selection,setSelection]=useState(initialSelection),[listOpen,setListOpen]=useState(false),[sideOpen,setSideOpen]=useState(false)
  const [pineView,setPineView]=useState<{date:string; timeframe:string; trigger:HTMLButtonElement}|null>(null)
  const openPine=(button:HTMLButtonElement)=>{
    const params=new URLSearchParams(location.search)
    const minute=chartMode==='intraday'
    const chartDate=minute ? params.get('intraday_date') : null
    setPineView({date:chartDate && chartDate<end ? chartDate : end,timeframe:minute ? params.get('interval') || '1' : '1D',trigger:button})
  }
  const [watchOpen,setWatchOpen]=useState(false),[profileOpen,setProfileOpen]=useState(false)
  const [rangeVersion,setRangeVersion]=useState(0),[customRange,setCustomRange]=useState(false)
  // While TWSE trades, a stock opens on today's minute candles and its minute
  // view reads today; after the close, it opens on daily candles, and until the
  // day's official prices are in every view reads today from the live feed
  // (user, 2026-12-29). A fixed analysis date keeps its day, and a view named
  // in the URL (a reload, a link) keeps its view.
  const sessionOpen=session?.open
  const urlMode=useRef(new URLSearchParams(location.search).get('mode')),pickedMode=useRef(false)
  const opensLive=(open?:boolean)=>open===true&&!initialHornLookback&&initialSelection.dateMode==='latest'
  const [liveOpen,setLiveOpen]=useState(()=>opensLive(sessionOpen))
  const [range, setRange] = useState(phone?63:126), [tab, setTab] = useState((new URLSearchParams(location.search).get('tab')||initialTab)==='analysis'?'datasets':(new URLSearchParams(location.search).get('tab')||initialTab)), [chartMode, setChartMode] = useState(initialHornLookback?'daily':urlMode.current||(initialIntraday||liveOpen ? 'intraday' : 'daily'))
  // The session may be known only after the page opened.
  useEffect(()=>{if(!liveOpen&&!pickedMode.current&&opensLive(sessionOpen)){setLiveOpen(true);if(!urlMode.current)setChartMode('intraday')}},[sessionOpen])
  useEffect(()=>{const q=new URLSearchParams(location.search);q.set('symbol',symbol);q.set('date_mode',selection.dateMode||'fixed');if(selection.dateMode==='latest')q.delete('date');else q.set('date',selection.date);q.set('mode',chartMode);q.set('tab',tab);q.delete('profile');if(selection.rule)q.set('rule_id',selection.rule);else q.delete('rule_id');history.replaceState(null,'',location.pathname+'?'+q)},[symbol,selection.date,selection.dateMode,selection.rule,chartMode,tab])
  const detailTabs=useRef<HTMLDivElement>(null),openedGap=useRef(false)
  const liveDate=useTaipeiDate()
  const [strategyDate,setStrategyDate]=useState('')
  const picker=useRef<PickChartDate|null>(null)
  const strategyLink=React.useMemo(()=>({picker,report:setStrategyDate}),[])
  const live = useData('/realtime/quotes?symbols=' + symbol, 10000)
  const awaiting = awaitsOfficialDay(session,latestDate,liveDate,live.data?.items)
  const end = selection.dateMode==='latest'?(awaiting||(initialIntraday||liveOpen)&&chartMode==='intraday'?liveDate:(latestDate||selection.date||today())):(selection.date||today())
  useEffect(()=>setCustomRange(false),[symbol,selection.dateMode==='fixed'?end:'latest',chartMode])
  const legacyRules = useData('/rules')
  const instrument = useData('/instruments/' + symbol+'?date='+end), prices = useHistoryResource('/prices/' + symbol + '?' + new URLSearchParams({ history: 'all', end }),symbol,selection.dateMode==='latest')
  const [brokerMethod,setBrokerMethod]=useState<'interval'|'daily'>('interval')
  const [institutionRounding,setInstitutionRounding]=useState<InstitutionRoundingModes>({foreign:'exact',trust:'exact'})
  const [brokerRounding,setBrokerRounding]=useState<InstitutionRounding>('daily_lots')
  const chips = useResource<ChipHistory>(chartMode === 'daily' || phone ? '/indicators/' + symbol + '/history?' + new URLSearchParams({end,algorithm:brokerMethod,foreign_rounding:institutionRounding.foreign,trust_rounding:institutionRounding.trust,broker_rounding:brokerMethod==='interval'?brokerRounding:'exact'}) : null, 30000)
  // Funds have no earnings: neither 公司基本資料 nor 估值, and a link to the
  // charts opens the first of their own tabs.
  const isCompany=instrument.data?.kind==='stock',shownTab=tab==='estimate'&&instrument.data&&!isCompany?'datasets':tab
  const chartPrices=prices.data
  const displayRows = withLiveDay(chartPrices?.items || [], live.data?.items?.[0], end, today())
  const signalHistory = useResource(tab === 'history' ? '/signals/' + symbol + '?' + query({...selection,date:end}) : null, 15000)
  const gaps = useData(tab === 'gaps' ? '/coverage/' + symbol : null, 15000)
  useEffect(() => { const handler = (e: KeyboardEvent) => { if (e.key === 'Escape'&&!e.defaultPrevented&&!pineView) onClose() }; window.addEventListener('keydown', handler); const previous = document.body.style.overflow; document.body.style.overflow = 'hidden'; return () => { document.body.style.overflow = previous; window.removeEventListener('keydown', handler) } }, [onClose,pineView])
  useEffect(()=>{if(initialTab==='gaps'&&!prices.loading&&!openedGap.current){const frame=requestAnimationFrame(()=>{openedGap.current=true;detailTabs.current?.scrollIntoView({block:'start'})});return()=>cancelAnimationFrame(frame)}},[initialTab,prices.loading])
  const liveHeadline:Row|undefined = currentQuotes<Row>(live.data?.items||[],liveDate)[0]
  const days=React.useMemo(()=>displayRows.map(row=>row.date),[chartPrices,displayRows.length,displayRows.at(-1)?.date]),pickMode=useCallback((mode:'intraday'|'daily')=>{pickedMode.current=true;setChartMode(mode)},[])
  const last = displayRows.at(-1), headline = chartMode==='intraday'?liveHeadline:(last?.date===end?last:undefined)
  if (phone) {
    const quote=chartMode==='intraday'?liveHeadline??last:headline??last,isLive=chartMode==='intraday'&&!!liveHeadline
    return <StockPhone mode={phone} symbol={symbol} stock={instrument.data} company={isCompany} quote={quote} live={isLive} quoteNote={isLive||quote?.provisional?'即時':quote?.date?dateText(quote.date).slice(5):''}
      days={days} date={end} latest={latestDate} dateMode={selection.dateMode} onDate={date=>setSelection({...selection,date,dateMode:'fixed'})} onLatest={()=>setSelection({...selection,dateMode:'latest'})}
      rules={legacyRules.data?.items||[]} rule={selection.rule} onRule={rule=>setSelection({...selection,rule})}
      chartMode={chartMode} onChartMode={pickMode} range={customRange?undefined:range} onRange={n=>{setRange(n);setRangeVersion(v=>v+1);setCustomRange(false)}}
      judged={strategyDate} pick={picker} chips={chips} method={brokerMethod} onMethod={setBrokerMethod} rounding={institutionRounding} onRounding={(who,mode)=>setInstitutionRounding(old=>({...old,[who]:mode}))} brokerRounding={brokerRounding} onBrokerRounding={setBrokerRounding}
      tab={shownTab} tabs={[...(isCompany?[['estimate','估值圖表']]:[]),['datasets','法人籌碼'],['chips','主力／分點'],['finance','財務營收'],['valuation','行情估值'],['events','股利事件'],['more','更多資料'],['history','歷史訊號'],['gaps','資料缺口']] as [string,string][]} onTab={setTab} pine={pinePreviewEnabled} onPine={openPine} onWatch={()=>setWatchOpen(true)} onProfile={()=>setProfileOpen(true)} onSelect={onSelect} onClose={onClose}
      overlays={<>{pinePreviewEnabled&&pineView&&<React.Suspense fallback={<div className="loading-row" role="status">載入進階分析…</div>}><PineWorkspace symbol={symbol} date={pineView.date} live={selection.dateMode==="latest"} initialTimeframe={pineView.timeframe} trigger={pineView.trigger} onClose={()=>setPineView(null)}/></React.Suspense>}{watchOpen&&<WatchGroupPicker symbol={symbol} onClose={()=>setWatchOpen(false)}/>}{profileOpen&&<CompanyProfile symbol={symbol} stock={instrument.data} onClose={()=>setProfileOpen(false)}/>}</>}
      chart={<ChartTagScope live={selection.dateMode==='latest'&&sessionOpen===true} paused={!!pineView}><PanelLayoutProvider daily={chartMode==='daily'}>{chartMode==='intraday'?<IntradayChart key={symbol} symbol={symbol} initialDate={end} cutoff={end} strategyLink={strategyLink}/>
        :<><Notice error={prices.error}/>{prices.loading&&!chartPrices?<div className="loading-row"><span className="spinner"/>載入行情</div>:<><PriceChart initialHornLookback={initialHornLookback} strategyLink={strategyLink} symbol={symbol} key={symbol + ":" + (selection.dateMode==='latest'?'latest':end)} rows={displayRows} visibleCount={range} rangeVersion={rangeVersion} onCustomRange={()=>setCustomRange(true)} institutionRounding={institutionRounding} onInstitutionRounding={(who,mode)=>setInstitutionRounding(old=>({...old,[who]:mode}))} brokerMethod={brokerMethod} onBrokerMethod={setBrokerMethod} brokerRounding={brokerRounding} onBrokerRounding={setBrokerRounding} chips={chips.data} chipsLoading={chips.loading} chipsError={chips.error} availableFrom={chartPrices?.available_from} availableTo={displayRows.at(-1)?.date} total={displayRows.length}/><p className="source-note">{displayRows.at(-1)?.provisional ? "當日日 K 為即時快照暫存，尚未校正；不納入盤後 SOP。" : "正式盤後日行情"}</p></>}</>}</PanelLayoutProvider></ChartTagScope>}
      strategy={<><StrategyInspector symbol={symbol} date={strategyDate} cutoff={end} link={strategyLink} mode={chartMode}/>{strategyDate ? <StockSOP symbol={symbol} date={strategyDate} rule={selection.rule}/> : <p>等待 K 線判定日期</p>}</>}
      data={<>{shownTab==='estimate'&&<ValuationCharts key={'estimate:'+symbol} symbol={symbol} date={end}/>}<DataExplorer key={symbol} section={shownTab} active={['datasets','chips','finance','valuation','events','more'].includes(shownTab)} symbol={symbol} date={end} kind={instrument.data?.kind}/>
  <StockHistory rows={signalHistory.data?.items||[]} date={end} active={tab==='history'}/>
  <section hidden={tab!=='gaps'}><QualityDetail symbol={symbol} date={end}/><CoverageDetails data={gaps.data}/></section></>}/>
  }
  return <section className="workbench" role="dialog" aria-modal="true" aria-label="個股研究工作台">{pinePreviewEnabled&&pineView&&<React.Suspense fallback={<div className="loading-row" role="status">載入進階分析…</div>}><PineWorkspace symbol={symbol} date={pineView.date} live={selection.dateMode==="latest"} initialTimeframe={pineView.timeframe} trigger={pineView.trigger} onClose={()=>setPineView(null)}/></React.Suspense>}{watchOpen&&<WatchGroupPicker symbol={symbol} onClose={()=>setWatchOpen(false)}/>}{profileOpen&&<CompanyProfile symbol={symbol} stock={instrument.data} onClose={()=>setProfileOpen(false)}/>}<header className="workbench-header"><button onClick={onClose}>← 返回</button><button className="workbench-list-toggle" onClick={()=>setListOpen(!listOpen)}>股票</button><div className="capital-heading"><h2>{symbol} {instrument.data?.name}</h2>{instrument.data&&<CapitalValue row={instrument.data} showDate/>}</div><strong className={'workbench-quote '+changeTone(headline?.change)}>{fmt(headline?.close,2)} <small>{chartMode==='intraday'?(liveHeadline?.change_rate==null?'—':formatSigned(liveHeadline.change_rate)+'%'):formatChangePercent(headline?.close,headline?.change)}</small>{chartMode==='intraday'?<small> · {today()} 即時</small>:<small className="quote-date">行情日期 {dateText(last?.date)}{last?.provisional?' · 即時':''}</small>}</strong><label>分析日期 <input type="date" aria-label="研究分析日期" value={end} max={today()} onChange={e=>setSelection({...selection,date:e.target.value,dateMode:"fixed"})}/></label><label>Excel SOP 規則<select aria-label="個股 SOP 規則版本" value={selection.rule} onChange={e=>setSelection({...selection,rule:e.target.value})}><option value="">最新版本</option>{legacyRules.data?.items?.map((r:Row)=><option key={r.id} value={r.id}>{r.name}</option>)}</select></label><span className="spacer"/><div className="stock-header-actions">{isCompany&&<button onClick={()=>setProfileOpen(true)}>公司基本資料</button>}<button disabled={!pinePreviewEnabled} title={pinePreviewEnabled?"用本站台股資料執行 Pine 腳本":"台股 Pine Script 相容性驗證中，正式版尚未開放"} onClick={e=>openPine(e.currentTarget)}>進階分析</button><button onClick={()=>setWatchOpen(true)}>加入自選</button></div><button className="workbench-side-toggle" onClick={()=>setSideOpen(!sideOpen)}>策略／籌碼</button><AnalysisDateStatus selected={end} latest={latestDate} mode={selection.dateMode} onLatest={()=>setSelection({...selection,dateMode:"latest"})}/></header><aside className={'workbench-list '+(listOpen?'open':'')}><StockList symbol={symbol} onSelect={s=>{onSelect(s);setListOpen(false)}}/></aside><div className="workbench-center"><ChartTagScope live={selection.dateMode==='latest'&&sessionOpen===true} paused={!!pineView}><PanelLayoutProvider daily={chartMode==='daily'}><div className="segmented chart-mode"><button className={chartMode === 'intraday' ? 'selected' : ''} onClick={() => {pickedMode.current=true;setChartMode('intraday')}}>分時／分鐘 K</button><button className={chartMode === 'daily' ? 'selected' : ''} onClick={() => {pickedMode.current=true;setChartMode('daily')}}>日 K</button></div>{chartMode === 'intraday' ? <IntradayChart key={symbol} symbol={symbol} initialDate={end} cutoff={end} strategyLink={strategyLink}/> : <><div className="chart-toolbar"><div><span className="quiet-label">PRICE & VOLUME</span>{last?.market === 'emerging' && <span className="small-note">興櫃 HLC · 無開盤價</span>}</div><div className="segmented small">{[[21, '1M'], [63, '3M'], [126, '6M'], [252, '1Y'], [1260, '5Y']].map(([v, text]) => <button key={v} title={'約 ' + v + ' 根日 K'} className={!customRange && range === v ? 'selected' : ''} onClick={() => {setRange(Number(v));setRangeVersion(n=>n+1);setCustomRange(false)}}>{text}</button>)}</div></div><Notice error={prices.error}/>{prices.loading && !chartPrices ? <div className="loading-row"><span className="spinner"/>載入行情</div> : <><p className="source-note">{displayRows.at(-1)?.provisional ? "當日日 K 為即時快照暫存，尚未校正；不納入盤後 SOP。" : "正式盤後日行情"}</p><PriceChart initialHornLookback={initialHornLookback} strategyLink={strategyLink} symbol={symbol} key={symbol + ":" + (selection.dateMode==='latest'?'latest':end)} rows={displayRows} visibleCount={range} rangeVersion={rangeVersion} onCustomRange={()=>setCustomRange(true)} institutionRounding={institutionRounding} onInstitutionRounding={(who,mode)=>setInstitutionRounding(old=>({...old,[who]:mode}))} brokerMethod={brokerMethod} onBrokerMethod={setBrokerMethod} brokerRounding={brokerRounding} onBrokerRounding={setBrokerRounding} chips={chips.data} chipsLoading={chips.loading} chipsError={chips.error} availableFrom={chartPrices?.available_from} availableTo={displayRows.at(-1)?.date} total={displayRows.length}/></>}</>}</PanelLayoutProvider></ChartTagScope><div className="research-tabs workbench-content-tabs" ref={detailTabs}>{[...(isCompany?[['estimate','估值圖表']]:[]),['datasets','法人籌碼'],['chips','主力／分點'],['finance','財務營收'],['valuation','行情估值'],['events','股利事件'],['more','更多資料'],['history','歷史訊號'],['gaps','資料缺口']].map(([id,label])=><button key={id} className={shownTab===id?'active':''} onClick={()=>setTab(id)}>{label}</button>)}</div>  {shownTab==='estimate'&&<ValuationCharts key={'estimate:'+symbol} symbol={symbol} date={end}/>}<DataExplorer key={symbol} section={shownTab} active={['datasets','chips','finance','valuation','events','more'].includes(shownTab)} symbol={symbol} date={end} kind={instrument.data?.kind}/>
  <StockHistory rows={signalHistory.data?.items||[]} date={end} active={tab==='history'}/>
  <section hidden={tab!=='gaps'}><QualityDetail symbol={symbol} date={end}/><CoverageDetails data={gaps.data}/></section>
</div><aside className={'workbench-side '+(sideOpen?'open':'')}><WorkbenchSide symbol={symbol} date={strategyDate} company={isCompany} onValuationCharts={()=>{setTab('estimate');setSideOpen(false);requestAnimationFrame(()=>detailTabs.current?.scrollIntoView({block:'start'}))}}><StrategyInspector symbol={symbol} date={strategyDate} cutoff={end} link={strategyLink} mode={chartMode}/>{strategyDate ? <StockSOP symbol={symbol} date={strategyDate} rule={selection.rule}/> : <p>等待 K 線判定日期</p>}</WorkbenchSide></aside></section>
}

// The stock page's verdict of the Excel rules: the market list's 籌碼訊號,
// then its 短線方向 and %短線方向 columns, one at a time behind tabs.
const directionTabs = [['lots', '短線方向'], ['percent', '%短線方向']] as const
type DirectionView = typeof directionTabs[number][0]
function StockSOP({symbol,date,rule}: {symbol:string;date:string;rule:string}) {
  const signals = useResource('/signals/' + symbol + '?' + query({date,rule}) + '&exact=true', 15000)
  const signal = signals.data?.items?.[0]
  const m = signal?.metrics || {}, ev = signal?.evidence || {}
  const [view, setView] = useStoredChoice<DirectionView>('twstock:sop-direction-tab', directionTabs, 'lots')
  const percent = view === 'percent'
  const direction: string = (percent ? signal?.percent_direction?.direction : signal?.direction) || 'insufficient'
  const directionConditions: Row = (percent ? signal?.percent_direction?.conditions : ev.direction_conditions) || {}
  // %短線方向 never reads the interval lots; it lists its own missing inputs.
  const missing: string[] = percent
    ? [...new Set([...(signal?.missing || []).filter((n: string) => !n.endsWith('區間淨張數')), ...(signal?.percent_direction?.missing || [])])]
    : signal?.missing || []
  const conditionRows = (conditions: Row, names: (key: string) => string) => <div className="conditions">{Object.entries(conditions).map(([key, value]) => <div key={key}><span className={value ? 'condition-pass' : 'condition-fail'}>{value ? '✓' : '—'}</span><GlossaryText text={names(key)}/></div>)}</div>
  return <><h3><Term term="SOP"/> · {dateText(date)}</h3>
    <InstitutionalIndicators symbol={symbol} date={date}/>
    <div className="signal-heading"><div><h3>{dateText(date)} 的分析</h3><p>{labels.finmind} · 規則 #{signal?.rule_id || rule || '最新'}</p></div><Badge value={signal?.list_signal || 'insufficient'}/></div>
    <div className="indicator-grid">{[['投信 3 日／成交量', 'f'], ['主力 5 日／股本', 'g'], ['投信 10 日／股本', 'd']].map(([label, key]) => <div key={key}><span>{label}</span><strong>{pct(m[key])}</strong></div>)}</div>
    {signals.error && <Notice error={signals.error}/>}
    {signals.loading && <p role="status">讀取當日 SOP 分析…</p>}
    {signals.data && !signal && <div className="notice"><Icon name="info"/>所選日期尚無這套算法的分析。可先確認來源資料與重算進度。</div>}<AdminOnly><div className="source-note">{ev.confirmed_no_trade_dates?.length > 0 && <>已確認零成交日：{ev.confirmed_no_trade_dates.join("、")}。原始成交股數、金額及筆數皆為零，該日主力淨買超據此計為零。<br/></>}{ev.algorithm_version && <>算法版本：{publicText(ev.algorithm_version)}</>}</div></AdminOnly>
    {conditionRows(ev.list_conditions || {}, key => conditionName(key, ev))}
    <section className="sop-direction">
      <TabList label="短線方向算法" className="direction-tabs" tabs={directionTabs} value={view} onChange={setView} idPrefix="sop-direction-" panelId={() => 'sop-direction-panel'}/>
      <div id="sop-direction-panel" role="tabpanel" aria-labelledby={'sop-direction-' + view}>
        <div className="sop-direction-verdict"><span>判定</span><Badge value={direction} text={direction === 'bearish' ? '偏空' : undefined}/></div>
        <div className="indicator-grid"><DirectionMetrics signal={signal} percent={percent}/></div>
        {conditionRows(directionConditions, key => conditionName(key, ev, percent))}
      </div>
    </section>
    {missing.length > 0 && <div className="notice"><Icon name="info"/><span>尚缺：{publicText(missing.join('、'))}</span></div>}
    <AdminOnly><div className="source-note">算法：{labels.finmind}<br/>資料版本：{signal?.revision || '—'} · 計算時間：{timeText(signal?.created_at)}<br/>{ev.historical_basis || '依所選日期以前的資料計算；缺漏數值不會補成零。'}</div></AdminOnly></>
}


// The kinds of the system's own jobs, for the data center's filter.
const systemJobKinds=['datasets','daily','sync','recalculate','quality_audit','official','market_data','mops-income','mops-function','mops-conferences','bootstrap']
function DataCenter({ openPineRun, openBacktest, initialDate, openQualityStock, jobKind,jobSearch,jobScope,onJobScopeChange,onJobKindChange,onJobSearchChange,jobsData, jobPage, jobPageSize, jobState, onJobStateChange, onJobPageChange, onJobPageSizeChange, notify }: { jobKind:string;jobSearch:string;jobScope:string;onJobScopeChange:(v:string)=>void;onJobKindChange:(v:string)=>void;onJobSearchChange:(v:string)=>void;initialDate:string; openQualityStock:(symbol:string,date:string)=>void; jobsData: any; jobPage: number; jobPageSize: number; jobState: string; onJobStateChange: (state: string) => void; onJobPageChange: (page: number) => void; onJobPageSizeChange: (size: number) => void; notify: (s: string) => void; openPineRun: (rule: number, run: number) => void; openBacktest: (run: number) => void }) {
	const canManage=useManageData()
 const [section,setSection]=useState('jobs'),[createOpen,setCreateOpen]=useState(false)
 const jobsPanelRef = useRef<HTMLElement>(null), scrollToJobs = useRef(false)
	useEffect(() => {
	  if (scrollToJobs.current && !jobsData.loading && jobsData.data?.page === jobPage && jobsData.data?.page_size === jobPageSize && jobsData.data?.state === jobState) {
	    scrollToJobs.current = false
	    jobsPanelRef.current?.scrollIntoView({ block: 'start', behavior: 'auto' })
	  }
	}, [jobsData.data, jobsData.loading, jobPage, jobPageSize, jobState])
  const [start, setStart] = useState(yearsAgo()), [end, setEnd] = useState(today()), [symbols, setSymbols] = useState(''), [busy, setBusy] = useState(false), [selectedJob, setSelectedJob] = useState<number | null>(null), [coverageStatus, setCoverageStatus] = useState(''), [page, setPage] = useState(1)
  const coverage = useData(section === 'coverage' ? '/coverage?' + new URLSearchParams({ status: coverageStatus, page: String(page) }) : null, 20000)
  const datasetCatalog = useData('/datasets')
  const datasetName = (id: string) => id.startsWith('official:') ? `官方${labels[id.split(':')[1]]||''}${labels[id.split(':')[2]]||'資料'}` : datasetCatalog.data?.items?.find((d: Row) => d.id === id)?.name || labels[id] || '資料集'
  const detail = useData(selectedJob ? '/jobs/' + selectedJob : null, 8000)
  async function queue(kind: string) {
    setBusy(true)
    try { const response = await post('/jobs', { kind, params: { start, end, symbols: symbols.split(/[,\s，]+/).filter(Boolean) } }); notify(response.message); setSelectedJob(null); if (jobPage === 1) jobsData.reload(); else onJobPageChange(1) } catch (e) { notify((e as Error).message) } finally { setBusy(false) }
  }
  async function control(id: number, action: string) { try { await post('/jobs/' + id + '/control', { action }); if (jobState && jobState !== (action === 'pause' ? 'paused' : 'queued') && selectedJob === id) setSelectedJob(null); jobsData.reload(); detail.reload() } catch (e) { notify((e as Error).message) } }
  return <div className="data-center"><div className="research-tabs">{[['jobs','排程任務'],['quality','缺漏追蹤'],['coverage','資料覆蓋'],['catalog','資料目錄']].map(([k,v])=><button key={k} className={section===k?'active':''} onClick={()=>setSection(k)}>{v}</button>)}</div>
 {section==='jobs'&&<><TaskSummary onState={onJobStateChange}/><PipelineProgress items={jobsData.data?.pipelines} onOpen={setSelectedJob}/><div className="task-toolbar">{canManage&&<button className="primary" onClick={()=>setCreateOpen(v=>!v)}>＋建立工作</button>}<div className="job-scope" role="group" aria-label="工作範圍">{[['','全部'],['system','系統工作'],['user','使用者任務']].map(([k,v])=><button key={k} className={jobScope===k?'active':''} aria-pressed={jobScope===k} onClick={()=>{setSelectedJob(null);onJobScopeChange(k)}}>{v}</button>)}</div><PhoneBehind title="篩選" count={[jobKind,jobSearch].filter(Boolean).length}><select aria-label="工作類型" value={jobKind} onChange={e=>onJobKindChange(e.target.value)}><option value="">全部類型</option>{(jobScope==='user'?['screening','backtest','pine_notify']:jobScope==='system'?systemJobKinds:['screening','backtest','pine_notify',...systemJobKinds]).map(k=><option key={k} value={k}>{labels[k]||k}</option>)}</select><input aria-label="搜尋工作" placeholder="工作編號或訊息" value={jobSearch} onChange={e=>onJobSearchChange(e.target.value)}/></PhoneBehind></div>{canManage&&createOpen&&<><div className="data-top"><section className="panel"><div className="panel-header"><div><h2>歷史資料補抓</h2><p>指定日期與標的；留空代號即為全部市場</p></div><Icon name="database"/></div><div className="panel-body"><div className="form-grid"><label>開始日期<input type="date" value={start} onChange={e => setStart(e.target.value)}/></label><label>結束日期<input type="date" value={end} max={today()} onChange={e => setEnd(e.target.value)}/></label><label className="wide">股票代號<input value={symbols} onChange={e => setSymbols(e.target.value)} placeholder="全部市場，或輸入 2330, 0050, 8299"/></label></div><div className="form-actions"><button className="primary" disabled={busy} onClick={() => queue('sync')}><Icon name="play" size={16}/>{busy ? '建立工作中…' : '建立補抓工作'}</button><button disabled={busy} onClick={() => queue('official')}>核對當日官方資料</button></div><p className="small-note">先前已下載的資料會去重。免費模式預設每小時 250 次請求，額度不足會保存進度後等待。</p></div></section></div><div className="form-actions"><button onClick={()=>queue('recalculate')}>建立分析重算</button><button onClick={()=>queue('quality_audit')}>建立缺漏查核</button></div></>}  <section className="panel jobs-panel" ref={jobsPanelRef}><div className="panel-header"><div><h2>{jobScope==='user'?'使用者任務':jobScope==='system'?'系統工作':'背景工作'}</h2><p>{jobScope==='user'?'所有會員的快速選股、策略回測與 Pine 腳本通知；':''}執行中 → 等待重試 → 已暫停 → 佇列中 → 已完成；同狀態由新到舊</p></div><div className="job-header-controls"><label>狀態<select aria-label="背景工作狀態" value={jobState} onChange={e => { scrollToJobs.current = true; setSelectedJob(null); onJobStateChange(e.target.value) }}><option value="">全部狀態</option>{['running', 'waiting', 'paused', 'queued', 'completed','errors','data_pending','resolved'].map(state => <option key={state} value={state}>{labels[state]}</option>)}</select></label><button className="icon-button subtle" onClick={jobsData.reload} title="更新工作"><Icon name="refresh"/></button></div></div><Notice error={jobsData.error}/>{jobsData.loading && !jobsData.data && <div className="loading-row"><span className="spinner"/>讀取背景工作</div>}<div aria-busy={jobsData.loading}><JobList items={jobsData.data?.items||[]} serverTime={jobsData.data?.server_time} selected={selectedJob} onSelect={setSelectedJob} onControl={control} onOpenPine={openPineRun} onOpenResult={job => job.kind === 'screening' ? location.assign('/?screen_run=' + job.params.run_id) : openBacktest(job.params.run_id)} datasetName={datasetName} icon={(name,size)=><Icon name={name} size={size}/>}/></div>{!jobsData.loading && !jobsData.error && jobsData.data?.items?.length === 0 && <Empty title={jobState ? '沒有符合此狀態的背景工作' : '尚無背景工作'} text={jobState ? '目前沒有「' + labels[jobState] + '」的工作，可切換其他狀態或顯示全部。' : '建立補抓或重算工作後，會顯示在這裡。'} action={jobState ? <button onClick={() => { scrollToJobs.current = true; setSelectedJob(null); onJobStateChange('') }}>顯示全部工作</button> : undefined}/>}<nav className="pagination job-pagination" aria-label="背景工作分頁"><span>共 {fmt(jobsData.data?.total ?? 0)} 筆 · 第 {jobsData.data?.page ?? jobPage} / {jobsData.data?.total_pages ?? 1} 頁</span><div className="job-pagination-controls"><label>每頁<select aria-label="每頁背景工作筆數" value={jobPageSize} disabled={jobsData.loading} onChange={e => { scrollToJobs.current = true; setSelectedJob(null); onJobPageSizeChange(Number(e.target.value)) }}>{[10, 20, 50].map(size => <option key={size} value={size}>{size} 筆</option>)}</select></label><button aria-label="背景工作上一頁" disabled={jobsData.loading || jobPage <= 1} onClick={() => { scrollToJobs.current = true; setSelectedJob(null); onJobPageChange(jobPage - 1) }}>上一頁</button><button aria-label="背景工作下一頁" disabled={jobsData.loading || jobPage >= (jobsData.data?.total_pages ?? 1)} onClick={() => { scrollToJobs.current = true; setSelectedJob(null); onJobPageChange(jobPage + 1) }}>下一頁</button></div></nav>{selectedJob && detail.data && <div className="job-detail job-drawer"><div className="panel-header"><h3>{labels[detail.data.kind]||detail.data.kind} #{selectedJob} · 明細與報告</h3><div className="form-actions"><button onClick={() => { const url = URL.createObjectURL(new Blob([JSON.stringify(detail.data, null, 2)], { type: "application/json" })); const a = document.createElement("a"); a.href = url; a.download = "twstock-job-" + selectedJob + ".json"; a.click(); URL.revokeObjectURL(url) }}>下載報告</button><button className="icon-button" onClick={() => setSelectedJob(null)}><Icon name="close"/></button></div></div>{(detail.data.creator||jobSubject(detail.data,datasetName))&&<div className="job-detail-owner">{detail.data.creator&&<span>建立者 <b>{detail.data.creator}</b></span>}{jobSubject(detail.data,datasetName)&&<span>{jobSubject(detail.data,datasetName)}</span>}<span>建立於 {timeText(detail.data.created_at)}</span></div>}<p>{detail.data.resolution}</p>{detail.data.attempt_history?.length>0&&<details><summary>重試歷程（最近 50 筆）</summary>{detail.data.attempt_history.map((a:Row,i:number)=><p key={i}>{timeText(a.recorded_at)} · 第 {a.attempt} 次 · {publicText(a.message)} · {fmt(a.row_count)} 筆資料</p>)}</details>}<JobProcessing job={detail.data} onOpen={setSelectedJob}/><div className="job-detail-schedule"><JobRetrySchedule state={detail.data.state} nextRun={detail.data.next_run} serverTime={detail.data.server_time}/></div>{detail.data.kind === "screening" && detail.data.params?.run_id > 0 && <p><a href={`/?screen_run=${detail.data.params.run_id}`}>開啟選股結果 #{detail.data.params.run_id}</a></p>}{detail.data.kind === "backtest" && detail.data.params?.run_id > 0 && <p><button className="link-button" onClick={() => openBacktest(detail.data.params.run_id)}>開啟回測結果 #{detail.data.params.run_id}</button></p>}{detail.data.kind === "official" && Array.isArray(detail.data.report) && <div className="table-scroll"><table><thead><tr><th>市場</th><th>資料集</th><th className="num">來源筆數</th><th className="num">新增／更新</th><th className="num">比對差異</th></tr></thead><tbody>{detail.data.report.map((v: Row, i: number) => <tr key={i}><td>{labels[v.market]}</td><td>{datasetName(v.dataset)}</td><td className="num">{fmt(v.source_rows)}</td><td className="num">{fmt(v.added_or_updated)}</td><td className="num">{fmt(v.differences)}</td></tr>)}</tbody></table></div>}<div className="table-scroll"><table><thead><tr><th>資料集</th><th>狀態</th><th className="num">項目數</th><th className="num">資料筆數</th></tr></thead><tbody>{detail.data.summary?.map((x: Row, i: number) => <tr key={i}><td>{datasetName(x.dataset)}</td><td><Badge value={x.status}/></td><td className="num">{fmt(x.count)}</td><td className="num">{fmt(x.rows)}</td></tr>)}</tbody></table></div><details><summary>最近及異常明細（最多 200 筆）</summary><div className="table-scroll"><table><thead><tr><th>代號</th><th>資料集</th><th>狀態</th><th>說明</th></tr></thead><tbody>{detail.data.items?.map((x: Row) => <tr key={x.id}><td>{x.symbol}</td><td>{datasetName(x.dataset)}</td><td><Badge value={x.state}/></td><td className="wrap">{publicText(x.message)}</td></tr>)}</tbody></table></div></details></div>}</section>
</>}
 {section==='quality'&&<><QualityTracker initialDate={initialDate} openStock={openQualityStock} notify={notify}/><AdminOnly><ShareActionChecks openStock={openQualityStock} notify={notify}/></AdminOnly></>}
 {section==='coverage'&&<>  <section className="panel"><div className="panel-header"><div><h2>資料覆蓋與缺口</h2><p>按標的及下載區間記錄，不以固定筆數假設完整</p></div><select aria-label="資料狀態" value={coverageStatus} onChange={e => { setCoverageStatus(e.target.value); setPage(1) }}><option value="">全部狀態</option>{['fetched', 'no_data', 'no_trades', 'source_missing', 'partial', 'failed', 'subscription_required', 'unavailable'].map(x => <option key={x} value={x}>{labels[x]}</option>)}</select></div><div className="coverage-summary">{coverage.data?.summary?.map((x: Row, i: number) => <span key={i}>{datasetName(x.dataset)}<b>{fmt(x.count)}</b><Badge value={x.status}/></span>)}</div><Notice error={coverage.error}/><div className="table-scroll"><table><thead><tr><th>標的</th><th>資料集</th><th>範圍</th><th>狀態</th><th className="num">筆數</th></tr></thead><tbody>{coverage.data?.items?.map((x: Row, i: number) => <tr key={i}><td>{x.symbol} <span className="muted">{x.name}</span></td><td>{datasetName(x.dataset)}</td><td className="muted">{dateText(x.start_date)} — {dateText(x.end_date)}</td><td title={publicText(x.message)}><Badge value={x.status}/></td><td className="num">{fmt(x.rows)}</td></tr>)}</tbody></table></div>{!coverage.data && !coverage.error ? <div className="loading-row" role="status">載入資料覆蓋…</div> : !coverage.data?.items?.length && <Empty title="尚無這個條件的覆蓋紀錄"/>}<div className="pagination"><span>第 {page} 頁</span><div><button disabled={page <= 1} onClick={() => setPage(page - 1)}>上一頁</button><button disabled={(coverage.data?.items?.length || 0) < 50} onClick={() => setPage(page + 1)}>下一頁</button></div></div></section></>}
 {section==='catalog'&&<DatasetCenter/>}</div>
}
const thresholdFields:[string,string,number][] = [["hold_volume_min","續抱：投信3日占成交量門檻",10],["launch_volume_min","閃電：投信3日占成交量門檻",10],["launch_trust_min","閃電：投信5日占股本門檻",1],["launch_broker_min","閃電：主力5日占股本門檻",1],["improve_broker_min","主力改善：主力5日占股本門檻",1],["direction_trust_min","偏多／偏空：當日投信比例門檻",2]]
function Rules({ data, notify }: { data: any; notify: (s: string) => void }) {
  const canManage=useManageData()
  const [name, setName] = useState(''), [values, setValues] = useState<Record<string, number>>(Object.fromEntries(thresholdFields.map(([k, , v]) => [k, v]))), [busy, setBusy] = useState(false)
  useEffect(() => { const p = data.data?.items?.[0]?.params; if (p) setValues(Object.fromEntries(thresholdFields.map(([k]) => [k, Number((p[k] * 100).toFixed(6))]))) }, [data.data])
  async function save(e: React.FormEvent) { e.preventDefault(); setBusy(true); try { const res = await post('/rules', { name, params: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v / 100])) }); notify('規則 #' + res.rule_id + ' 已建立，工作 #' + res.job_id + ' 正在重算'); setName(''); data.reload() } catch (e) { notify((e as Error).message) } finally { setBusy(false) } }
  return <><AdminOnly><PhoneAbout title="規則說明"><div className="notice"><Icon name="info"/><span>沿用原本 Excel SOP 的判斷順序與門檻，新版本的短線方向採用主力副圖預設的區間重新排名與每日整張累計。規則版本與歷史結果獨立保留。自訂策略不會改寫這些規則。預設依 Excel 實際公式：投信成交量門檻為 10%，方向條件為「≥2% 或等於 0」。修改門檻會建立新版本，舊結果仍保留。</span></div></PhoneAbout></AdminOnly><div className="data-top"><section className="panel"><div className="panel-header"><div><h2>建立 Excel SOP 規則版本</h2><p>單位為百分比，條件優先順序固定</p></div><Icon name="sliders"/></div><form className="panel-body" onSubmit={save}><label>版本名稱<input value={name} onChange={e => setName(e.target.value)} required maxLength={80} placeholder="例如：低門檻觀察 v2"/></label><div className="form-grid">{thresholdFields.map(([key, label]) => <label key={key}>{label}<div className="input-unit"><input type="number" min="0" max="100" step="0.01" required value={values[key]} onChange={e => setValues({ ...values, [key]: Number(e.target.value) })}/><span>%</span></div></label>)}</div><button className="primary" disabled={busy||!canManage}>{busy ? '儲存中…' : '儲存新版本並重算'}<Icon name="arrow" size={16}/></button></form></section><section className="panel priority-guide"><div className="panel-header"><h2>訊號判斷順序</h2></div><div className="panel-body">{[['01', 'hold', 'E 比昨日下降，F 達門檻'], ['02', 'launch', 'E、F、G 同時達門檻'], ['03', 'improve', 'G 連三日提高，且達門檻'], ['04', 'bearish', 'F 與 G 同時小於零'], ['05', 'none', '資料足夠，其他條件未成立']].map(([n, key, text]) => <div className="priority-row" key={n}><span>{n}</span><div><strong>{labels[key]}</strong><p><GlossaryText text={text}/></p></div></div>)}<div className="source-note">第一個符合的條件即為名單訊號。<br/>偏多／偏空另行判斷，不與名單訊號合併。</div></div></section></div><section className="panel"><div className="panel-header"><h2>版本紀錄</h2></div><div className="table-scroll"><table><thead><tr><th>版本</th><th>名稱</th><th>建立時間</th><th>狀態</th></tr></thead><tbody>{data.data?.items?.map((x: Row, i: number) => <tr key={x.id}><td>#{x.id}</td><td>{x.name}</td><td>{timeText(x.created_at)}</td><td><Badge value={i === 0 ? 'complete' : 'none'} text={i === 0 ? '目前預設版本' : '可查詢歷史結果'}/></td></tr>)}</tbody></table></div></section></>
}
function Settings({ notify }: { notify: (s: string) => void }) {
  const canManage=useManageData()
  const providers = useData(canManage?'/providers':null), [token, setToken] = useState(''), [removeToken, setRemoveToken] = useState(false), [enabled, setEnabled] = useState(true), [paid, setPaid] = useState(false), [realtimeEnabled, setRealtimeEnabled] = useState(false), [limit, setLimit] = useState(250), [busy, setBusy] = useState(false), [testing, setTesting] = useState(false)
  const config = providers.data?.items?.[0]
  useEffect(() => { if (config) { setEnabled(config.enabled); setPaid(config.paid_enabled); setRealtimeEnabled(config.realtime_enabled); setLimit(config.requests_per_hour) } }, [config])
  async function save(e: React.FormEvent) { e.preventDefault(); setBusy(true); try { const payload: Row = { enabled, paid_enabled: paid, realtime_enabled: realtimeEnabled, requests_per_hour: limit }; if (removeToken || token) payload.token = removeToken ? '' : token; await post('/providers/finmind', payload, 'PUT'); setToken(''); setRemoveToken(false); providers.reload(); notify('資料來源設定已儲存；可在資料中心補抓歷史') } catch (e) { notify((e as Error).message) } finally { setBusy(false) } }
  async function test() { setTesting(true); try { const result = await post('/providers/finmind/test'); notify(result.message); providers.reload() } catch (e) { notify((e as Error).message) } finally { setTesting(false) } }

  return <><div className="settings-grid">{canManage&&<section className="panel"><div className="panel-header"><div><h2>FinMind</h2><p>完整台股資料 · Sponsor 即時行情與主力</p></div><Badge value={config?.configured ? 'complete' : 'none'} text={config?.configured ? '已設定金鑰' : '匿名免費模式'}/></div><form className="panel-body" onSubmit={save}><Notice error={providers.error}/><label>API Token<input type="password" autoComplete="off" value={token} onChange={e => setToken(e.target.value)} placeholder={config?.configured ? '已保存 ••••••••，留空維持原金鑰' : '貼上 FinMind Token；也可保持免費匿名模式'}/></label><p className="small-note">金鑰由後端加密保存，不會回傳到瀏覽器。</p><div className="settings-toggles"><label className="checkbox"><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)}/>啟用 FinMind</label><label className="checkbox"><input type="checkbox" checked={paid} onChange={e => setPaid(e.target.checked)}/>啟用 Sponsor 付費資料</label><label className="checkbox"><input type="checkbox" checked={realtimeEnabled} onChange={e => setRealtimeEnabled(e.target.checked)}/>交易時段背景收集即時行情（需先驗證 Sponsor）</label>{config?.configured && <label className="checkbox"><input type="checkbox" checked={removeToken} onChange={e => setRemoveToken(e.target.checked)}/>移除已保存的金鑰</label>}</div><label>每小時請求上限<input type="number" min="10" max="10000" value={limit} onChange={e => setLimit(Number(e.target.value))}/></label><p className="small-note">依你的方案設定；實際額度不足時仍會自動等待。</p><div className="form-actions"><button className="primary" disabled={busy}>儲存設定</button><button type="button" disabled={testing} onClick={test}>{testing ? '測試連線中…' : '測試已保存的連線'}</button></div>{config?.last_test && <div className="test-result"><div><Badge value={config.sponsor_verified || config.last_test.free_ok ? 'complete' : 'failed'}/><span>{config.last_test.message}</span></div><p>{config.last_test.paid_message}</p>{!config.last_test.free_ok && config.last_test.free_message && <p>{config.last_test.free_message}</p>}<p>{config.sponsor_verified ? 'Sponsor 已驗證，首次五年擴充資料補抓已排入工作。' : '付費與盤中實際連線仍待驗證。'}</p>{config.last_test.profile_notice && <p>{config.last_test.profile_notice}</p>}{config.last_test.usage?.limit != null && <p>API 用量 {fmt(config.last_test.usage.used)} / {fmt(config.last_test.usage.limit)}</p>}<small>{timeText(config.last_test.tested_at)}</small></div>}<p className="small-note">Sponsor 驗證後預設採官方額度的 90%；各資料集的實際測試結果可在資料中心查看。<br/>即時資料需於 2027-01-31 前在 FinMind 會員中心填寫姓名、電話及地址。</p><a className="text-button external-link" href="https://finmind.github.io/tutor/TaiwanMarket/Chip/" target="_blank" rel="noreferrer">查看 FinMind 官方資料說明 ↗</a></form></section>}</div>{canManage&&<><PineEngineSettings notify={notify}/><PineChartEngineSettings notify={notify}/><MailSettings/><SourceDiagnostics/></>}</>
}
markPhone()
createRoot(document.body.appendChild(Object.assign(document.createElement('div'), { id: 'update-gate' }))).render(<UpdateGate/>)
createRoot(document.getElementById('root')!).render(<React.StrictMode><ThemeProvider><React.Suspense fallback={<div className="boot">載入研究工具…</div>}>{location.pathname==='/oauth/authorize'?<AIConsent logo={<Logo/>}/>:<App/>}</React.Suspense></ThemeProvider></React.StrictMode>)


