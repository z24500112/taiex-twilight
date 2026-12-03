import { createRoot } from 'react-dom/client'
import { PriceChart } from '../../src/components/PriceChart'
import { IntradayChart } from '../../src/components/IntradayChart'
import { MarketData } from '../../src/components/MarketData'
import { PanelLayoutProvider } from '../../src/components/WorkbenchTools'
import { useResource } from '../../src/components/DataHooks'
import type { ChipHistory } from '../../src/chip-history'
import { type CandleRow } from '../../src/chart'
import '../../src/research.css'
import '../../src/indicators.css'
import '../../src/style.css'

const mode = new URLSearchParams(location.search).get('chart')
const daily: CandleRow[] = JSON.parse(document.getElementById('prices')!.textContent!)
function DailyChart() {
  const chips=useResource<ChipHistory>('/indicators/2330/history')
  return <PanelLayoutProvider><PriceChart rows={daily} visibleCount={90} chips={chips.data} chipsLoading={chips.loading}/></PanelLayoutProvider>
}
const chart = mode === 'day' ? <DailyChart/>
  : mode === 'minute' ? <IntradayChart symbol="2330" initialDate="2026-11-18" cutoff="2026-11-18"/>
  : <MarketData initialID={mode === 'index' ? 'IDX:TAIEX' : 'FUT:TX:NEAR'}/>
createRoot(document.getElementById('root')!).render(<main className="workbench-center" style={{height:'100vh'}}>{chart}</main>)
