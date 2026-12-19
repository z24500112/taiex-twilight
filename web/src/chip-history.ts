export type InstitutionRounding = "exact" | "daily_lots"
export type InstitutionRoundingModes = {foreign:InstitutionRounding;trust:InstitutionRounding}
export interface ChipWindow {
  period: number; from: string; net_shares: number | null; ratio: number | null
  status: string; missing_dates: string[]; sources: string[]; revision: number
}
export interface ChipPoint {
  broker_branch_counts?: {buyers:number;sellers:number;difference:number;revision:number} | null
  date: string; issued_shares: number | null; shares_date: string | null; shares_source: string | null
  foreign: ChipWindow[]; trust: ChipWindow[]; broker: ChipWindow[]
}
export interface ChipHistory { symbol: string; end: string; kind: string; items: ChipPoint[]; algorithm: string; revision: number; data_version: string; broker_rounding?:InstitutionRounding; institution_rounding?:InstitutionRoundingModes; institution_algorithms?:{foreign:string;trust:string} }
export function chipReason(window?: ChipWindow, provisional = false): string {
  if(provisional)return '當日正式籌碼尚未公布'
  if(!window)return '尚無此日正式籌碼'
  const reasons:Record<string,string>={new_listing:'新掛牌，未滿計算期間',insufficient_history:'歷史資料未滿計算期間',missing_data:`缺少 ${window.missing_dates.length} 個交易日資料`,missing_shares:'缺少當日有效發行股數',not_applicable:'股本比例不適用',complete:''}
  return reasons[window.status]??'資料狀態待確認'
}
export type ChipDayField = 'foreign_net'|'trust_net'|'broker_net'
/** The day's net a chip panel reads out when hovered, counted as its 近1日
 *  card counts it, so it can be checked against 籌碼K線 (user, 2026-12-19):
 *  外資／投信／主力 the day's 近1日 window under the panel's method and
 *  rounding. Until those arrive, or where the day has none, the raw value
 *  the bars show. 自營商 has no cards: it reads its raw net, rounded to whole
 *  lots on display as 籌碼K線 does (its month change on 2330 equals the
 *  raw holdings rounded at each end, not lots floored day by day). Shares. */
export function chipDayNet(field:ChipDayField,raw:number|null,point?:ChipPoint,provisional=false):number|null {
  const finite=(n:unknown)=>typeof n==='number'&&Number.isFinite(n)?n:null
  if (provisional) return raw
  const participant=({foreign_net:'foreign',trust_net:'trust',broker_net:'broker'} as const)[field]
  return finite(point?.[participant]?.find(w=>w.period===1)?.net_shares)??raw
}
