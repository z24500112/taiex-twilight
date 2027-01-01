import { publicText } from './display'
import { outdated, sawVersion } from './app-version'
export type Row = Record<string, any>
let csrf = ''
export const setCSRF = (value: string) => { csrf = value }
/** For a request api() does not make: one that answers with a file. */
export const csrfToken = () => csrf
export async function api<T = any>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers)
  if (options.body && !(options.body instanceof FormData)) headers.set('Content-Type', 'application/json')
  if (options.method && options.method !== 'GET' && !headers.has('X-CSRF-Token')) headers.set('X-CSRF-Token', csrf)
  // An old page changes nothing more: it is about to be loaded again (UpdateGate).
  if (options.method && options.method !== 'GET' && outdated()) throw new Error('暮盤已更新，請先重新整理頁面')
  const res = await fetch('/api/v1' + path, { ...options, headers, credentials: 'same-origin' })
  sawVersion(res.headers.get('X-Web-Version'))
  const data = await res.json().catch(() => ({ error: '服務回應格式異常' }))
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/auth/')) window.dispatchEvent(new Event('session-expired'))
    const message = path.startsWith('/providers') ? (data.error || '請求失敗') : publicText(data.error || '請求失敗')
    throw Object.assign(new Error(message), { status: res.status, code: data.code })
  }
  return data
}
export const post = (path: string, body: unknown = {}, method = 'POST') =>
  api(path, { method, body: JSON.stringify(body) })
export const fmt = (v: unknown, digits = 0) => v == null || v === '' ? '—' : Number(v).toLocaleString('zh-TW', { maximumFractionDigits: digits, minimumFractionDigits: digits })
export const pct = (v: unknown) => v == null ? '—' : fmt(Number(v) * 100, 2) + '%'
export const dateText = (v: string | undefined) => v ? v.slice(0, 10).replaceAll('-', '/') : '等待資料'
export const timeText = (v: string | undefined) => v ? new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(v)) : '—'
export const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei' }).format(new Date())
export const yearsAgo = () => { const d = new Date(today() + 'T12:00:00'); d.setFullYear(d.getFullYear() - 5); return d.toISOString().slice(0, 10) }
export const labels: Record<string, string> = {
  launch: '閃電發動點', hold: '續抱', improve: '主力斜率改善', bearish: '籌碼轉空', none: '無訊號',
  bullish: '偏多', neutral: '無方向', insufficient: '資料不足', not_applicable: '不適用',
  complete: '資料完整', partial: '部分可判定', incomplete: '資料不足', missing_data: '尚無分析',
  twse: '上市', tpex: '上櫃', emerging: '興櫃', unknown: '市場待確認', etf: 'ETF',
  errors: '待處理異常', resolved: '已處理異常', data_pending: '資料待核對', superseded: '已合併接續', queued: '佇列中', running: '執行中', waiting: '等待重試', paused: '已暫停', needs_input: '需要設定',
  completed: '已完成', completed_with_errors: '完成，含失敗項目', fetched: '已取得',
  pending: '待處理', failed: '失敗', no_data: '來源無資料', source_missing: '來源缺資料', skipped: '已略過', no_trades: '當日無成交', unavailable: '權限不足', subscription_required: '需付費或補檔',
  prices: '日行情', institutions: '法人買賣', shares: '歷史發行股數', broker: '主力集中度', analysis: 'SOP 分析',
  market_data:'指數／期貨資料',index_daily:'指數日行情',future_daily:'臺指期日行情',taiex_minute:'加權指數分鐘',tpex_minute:'櫃買指數分鐘',future_minute:'臺指期分鐘',contracts:'期貨合約對照',expiry:'合約到期日',index:'指數',future:'期貨',taifex:'期交所',screening: '多條件快速選股', backtest: '策略回測', pine_notify: 'Pine 腳本通知', cancelled: '已取消', quality_audit: '缺漏原因查核', datasets: '擴充資料／分鐘校正', bootstrap: '首次五年匯入', sync: '歷史補抓', daily: '每日盤後更新', recalculate: '分析重算', official: '官方補缺與核對', 'mops-income': '觀測站損益表補抓', 'mops-conferences': '觀測站法說會更新', 'mops-function': '財報附註功能別費用補抓', 'mops-insiders': '觀測站董監持股回補', 'sitca-holdings': '投信基金季持股匯入', MOPSFunctionExpense: '財報附註：員工福利、折舊及攤銷費用功能別', MOPSIncomeStatement: '公開資訊觀測站綜合損益表', MOPSInvestorConference: '公開資訊觀測站法人說明會', MOPSInsiderHoldings: '公開資訊觀測站董監事持股', SITCAFundHoldings: '投信投顧公會基金季持股',
  finmind: '系統籌碼算法・十五分點', excel: 'Excel 原始指標'
}

