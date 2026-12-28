// 操作手冊 (user, 2026-12-29): what a member can download on the page it is about.
// manuals/manuals.cjs makes the files.
const quick:[string,string]=['quick-screening','快速選股'],strategy:[string,string]=['strategy-research','策略研究']
export const manuals:Record<string,[string,string]>={screeners:quick,strategies:strategy,backtests:strategy}

export function ManualLink({view}:{view:string}) {
  const manual=manuals[view]
  if (!manual) return null
  return <a className="button-link manual-link" href={`/manuals/${manual[0]}.pdf`} download={`暮盤-${manual[1]}操作手冊.pdf`}>下載{manual[1]}操作手冊（PDF）</a>
}
