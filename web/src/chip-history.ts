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
