export type NavigationItem = { id: string; icon: string; label: string }
export type NavigationGroup = { id: string; label: string; items: NavigationItem[] }
export const navigationGroups: NavigationGroup[] = [
 {id:'intraday',label:'盤中即時',items:[{id:'realtime',icon:'bolt',label:'即時看盤'},{id:'heatmap',icon:'grid',label:'熱力圖'},{id:'flow',icon:'chart',label:'資金流向'},{id:'marketdata',icon:'chart',label:'指數／期貨'}]},
 // 當沖：隔日當沖參考名單（2026-12-17 使用者要求獨立成左側選單的新功能）。
 {id:'daytrade',label:'當沖',items:[{id:'daytrade',icon:'bolt',label:'隔日當沖名單'}]},
 {id:'afterhours',label:'盤後研究',items:[{id:'overview',icon:'grid',label:'盤後總覽'},{id:'calendar',icon:'calendar',label:'股市行事曆'},{id:'market',icon:'chart',label:'市場篩選'},{id:'disposition',icon:'alert',label:'處置股'},{id:'research',icon:'chart',label:'個股研究'},{id:'watch',icon:'star',label:'自選股'},{id:'screeners',icon:'filter',label:'快速選股'},{id:'pine-notify',icon:'bell',label:'Pine 腳本通知'},{id:'notify',icon:'bell',label:'通知設定'},{id:'strategies',icon:'sliders',label:'策略研究'},{id:'backtests',icon:'chart',label:'回測結果'}]},
 // 參數設定：分析規則與指標門檻。Excel 分析規則每位會員都看得到；融資比例設定只給有規則管理權限的管理員。
 {id:'parameters',label:'參數設定',items:[{id:'rules',icon:'sliders',label:'Excel 分析規則'},{id:'margin-levels',icon:'sliders',label:'融資比例設定'}]},
 {id:'management',label:'管理與設定',items:[{id:'data',icon:'database',label:'資料中心'},{id:'members',icon:'users',label:'會員管理'},{id:'notify-admin',icon:'bell',label:'通知管理'},{id:'ai-admin',icon:'link',label:'AI 管理'},{id:'settings',icon:'settings',label:'設定'}]}
]

type NavigationCapabilities = { manage_data?: boolean; manage_members?: boolean; manage_sources?: boolean; manage_rules?: boolean }

export function navigationForCapabilities(capabilities: NavigationCapabilities = {}, reminders = false, ai = false): NavigationGroup[] {
 const groups = navigationGroups.map(group => ({ ...group, items: group.items
  .filter(item => (item.id !== 'data' || capabilities.manage_data)
   && (item.id !== 'members' && item.id !== 'notify-admin' && item.id !== 'ai-admin' || capabilities.manage_members)
   && (item.id !== 'settings' || capabilities.manage_sources)
   && (item.id !== 'margin-levels' || capabilities.manage_rules))
  .map(item => ({ ...item })) }))
 // 個股提醒 is a module (策略優化模組): in the menu of who has it on.
 if (reminders) groups.find(group => group.id === 'afterhours')!.items.push({ id: 'reminders', icon: 'bell', label: '個股提醒' })
 // AI 連線, once an administrator opened it (user, 2026-12-28).
 if (ai) {
  const items = groups.find(group => group.id === 'afterhours')!.items
  items.splice(items.findIndex(item => item.id === 'notify') + 1, 0, { id: 'ai', icon: 'link', label: 'AI 連線' })
 }
 if (!capabilities.manage_data) {
  groups.find(group => group.id === 'afterhours')!.items.push({ id: 'data', icon: 'database', label: '我的任務' })
 }
 return groups.filter(group => group.items.length > 0)
}
