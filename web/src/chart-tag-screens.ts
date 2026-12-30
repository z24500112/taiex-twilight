// The days a 快速選股 template selects a stock, for its K線標籤 (user,
// 2026-12-31): the server judges them as the screening page does.
import {api} from './api'
import {addDays,selectedTexts,type TagScreen,type TagText} from './chart-tags'

type Days = {days:string[];from:string;end:string;earliest:string|null}

/** The last three years come first, being what the chart opens on, then the years before. */
export async function screenTexts(screen:TagScreen,symbol:string,end:string,signal:AbortSignal,onTexts:(texts:TagText[]) => void):Promise<void> {
  const ask = (range:Record<string,string>) => api<Days>(`/screeners/${screen.id}/days?`+new URLSearchParams({symbol,...range}),{signal})
  const recent = await ask({from:addDays(end,-3*365),end})
  onTexts(selectedTexts(recent.days,screen.name))
  if (!recent.earliest || recent.earliest >= recent.from) return
  const before = await ask({end:addDays(recent.from,-1)})
  onTexts(selectedTexts([...before.days,...recent.days],screen.name))
}
