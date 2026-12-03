import { renderToStaticMarkup } from 'react-dom/server'
import { AuthContext } from '../../src/components/Membership'
import { AdminOnly } from '../../src/components/AdminOnly'
import { RecoveryNotice } from '../../src/components/RecoveryNotice'
import { LiveStatus } from '../../src/components/Realtime'
import { TechnicalPanels } from '../../src/components/TechnicalPanels'
import { TechnicalControls } from '../../src/components/TechnicalControls'
import { ChipReadout } from '../../src/components/ChipReadout'
import { StockHistory } from '../../src/components/StockHistory'
import { HoldersView } from '../../src/components/OwnershipViews'
import { QualityDetail } from '../../src/components/Quality'
import { ExplanationTree } from '../../src/components/Strategies'
import { PipelineProgress, JobProcessing } from '../../src/components/PipelineProgress'
import { defaultTechnical, technicalSeries } from '../../src/technical'
import { attachHolderHistory } from '../../src/holder-chart'

const noop=()=>{}
const keys=['2026-11-06','2026-11-09','2026-11-13']
const points=attachHolderHistory(technicalSeries(keys.map(key=>({key,close:100,high:110,low:90,volume:10000}))),keys,[
 {date:'2026-11-06',ratio400:.8553,ratio1000:.8286,people400:730,people1000:394},
 {date:'2026-11-13',ratio400:.8425,ratio1000:.8116,change400:-1.28,change1000:-1.7,people400:720,people1000:390}
])
const settings={...defaultTechnical,showBandwidth:false,showKD:false,showMACD:false}
const recovery:any={id:1,state:'waiting_publication',symbol:'FUT:TX:NEAR',contract:'202611',session:'day',trading_date:'2026-11-18',start:'2026-11-18T01:00:00Z',end:'2026-11-18T01:06:00Z',missing_minutes:6,reason:'等待所屬交易日正式分鐘資料發布'}
export function renderNotices(identity:any){
 return renderToStaticMarkup(<AuthContext.Provider value={identity}>
  <section aria-label="角色預覽"><h1>{identity?.role==='admin'?'管理員':'一般會員'} · 提示顯示驗收</h1><p>相同測試資料，由實際頁面元件依身分呈現。</p>
  <p className="notice" role="status">一般行情提醒：此區間資料缺漏</p>
  <RecoveryNotice items={[recovery]}/><LiveStatus/>
  <TechnicalControls settings={{timeframe:'day',value:settings,save:noop,error:'',saving:false,ready:true}}/>
  <TechnicalPanels keys={keys} points={points} settings={settings} selectedKey={keys[2]} onHover={noop} onLeave={noop} onPin={noop} onKeyboard={noop}/>
  <ChipReadout participant="foreign" rounding="daily_lots"/>
  <HoldersView symbol="2330" start="2026-11-01" end="2026-11-18"/>
  <StockHistory date="2026-11-18" active rows={[{date:'2026-11-17',list_signal:'none',metrics:{e:.01,f:.02,g:.03},rule_id:7,revision:'test-version',evidence:{algorithm_version:'驗收算法版本'}}]}/>
  <QualityDetail symbol="2330" date="2026-11-18"/>
  <ExplanationTree value={{op:'gt',result:true,left:85,right:80,left_info:{stat_date:'2026-11-13',previous_stat_date:'2026-11-06',note:'歷史發布時間未驗證'}}}/>
  <PipelineProgress items={[{id:1,date:'2026-11-18',stages:[]}]} onOpen={noop}/><JobProcessing job={{}} onOpen={noop}/>
  </section>
 </AuthContext.Provider>)
}
export function guardMountsChild(identity:any){
 let mounted=false
 function Child(){mounted=true;return <p>管理診斷</p>}
 const html=renderToStaticMarkup(<AuthContext.Provider value={identity}><AdminOnly><Child/></AdminOnly></AuthContext.Provider>)
 return {mounted,html}
}
