import {test,after} from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import {r4Applies,r4Path,r4ExportPath,r4Tone,r4Status,r4Missing,r4NoticeLine} from '../src/r4.ts'

const directory=mkdtempSync(join(tmpdir(),'twstock-r4-tests-'))
after(()=>rmSync(directory,{recursive:true,force:true}))
const outfile=join(directory,'r4.cjs')
await build({entryPoints:[fileURLToPath(new URL('./fixtures/r4-render.tsx',import.meta.url))],outfile,bundle:true,platform:'node',format:'cjs',jsx:'automatic',loader:{'.css':'empty'},logLevel:'silent',plugins:[{
 name:'r4-data',setup(b){b.onLoad({filter:/[\\/]components[\\/]DataHooks\.ts$/},()=>({loader:'ts',contents:`
  export function useResource(path){return {data:globalThis.__r4?.[path]??null,error:'',loading:false,reload:()=>{}}}
 `}))}
}]})
const {render}=createRequire(import.meta.url)(outfile)

const answer=(code,active,label)=>({code,active,label})
// 2026-12-04 as the accepted workbook reads it.
const completed={asOf:'2026-12-04',legacyExcel:{C:'本波已結案',CHeader:'主狀態',F:'已解除／歷史首警',FHeader:'大回檔警報存續'},stateCode:null,scope:'completed',crashActive:false,
 risk:{score:25,maxScore:100,factors:{foreignFutures:0,marginDensity:0,price:1,otc:0}},
 r4:{mainReading:'前波反轉已達標，反彈後拉回觀察',crash:answer('OFF',false,'目前未啟動'),rebreak:answer('NONE',false,'無新有效預測'),reversal:answer('COMPLETED_TARGET',false,'前次已達標結案'),activeLockedLow:null},
 data:{status:'complete',complete:true,qualityNotes:[]},
 history:{currentFirstWarningDate:null,historicalFirstWarningDate:'2026-10-22',lastCrashRelease:{date:'2026-12-01',reasonCode:'dcReboundReset',reason:'原波反彈重置'},
  lastReversal:{noticeId:'bare_h_2026-11-30',stateCode:2,issuedAt:'2026-11-30',eventId:'e',lockedLow:36033.29,lockedLowDate:'2026-11-20',lockedLowKind:'收盤低點',displayEndedAt:'2026-12-01',displayEndReason:'target_complete_after_close',outcome:{status:'success',outcomeDate:'2026-12-01',daysToOutcome:1},target:41438.2835},
  lastRebreak:{noticeId:'p3_no_h_2026-11-27',stateCode:3,issuedAt:'2026-11-27',eventId:'e',lockedLow:36033.29,lockedLowDate:'2026-11-20',lockedLowKind:'收盤低點',displayEndedAt:'2026-11-30',displayEndReason:'replaced_by_new_notice',oneBreak:{status:'failure',outcomeDate:'2026-12-01',daysToOutcome:2},twoBreak:{status:'failure',outcomeDate:'2026-12-01',daysToOutcome:2},observedSeparatedBreakDates:[]},
  lastHoldClue:null,historicalLow:{closing:36033.29,closingDate:'2026-11-20',intraday:35442.41,intradayDate:'2026-11-23'}}}
// 2026-11-30: a reversal in force while the crash warning is still on.
const tracking={...completed,asOf:'2026-11-30',stateCode:2,scope:'monitoring',crashActive:true,
 r4:{mainReading:'大回檔警報有效；價格反轉追蹤中',crash:answer('ACTIVE',true,'警報有效'),rebreak:answer('NONE',false,'無新有效預測'),reversal:answer('ACTIVE',true,'價格反轉有效'),activeLockedLow:{value:36033.29,kind:'收盤低點',issuedAt:'2026-11-30',noticeId:'bare_h_2026-11-30'}}}

test('only the TAIEX, the TPEx index and TX futures carry the reading',()=>{
 for(const id of ['IDX:TAIEX','IDX:TPEX','FUT:TX:NEAR','FUT:TX:202612'])assert.equal(r4Applies(id),true,id)
 for(const id of ['IDX:OTHER','FUT:MTX:NEAR','2330',''])assert.equal(r4Applies(id),false,id)
 assert.equal(r4Path(''),'/market-data/r4')
 assert.equal(r4Path('2026-12-04'),'/market-data/r4?date=2026-12-04')
 assert.equal(r4ExportPath('2026-12-04'),'/api/v1/market-data/r4/export?date=2026-12-04')
})

test('unknown is its own state, never false',()=>{
 assert.equal(r4Tone(answer('ACTIVE',true,'')),'active')
 assert.equal(r4Tone(answer('OFF',false,'')),'off')
 assert.equal(r4Tone(answer('UNKNOWN',null,'')),'unknown')
 assert.equal(r4Missing(['margin','marketCap','other']),'上市融資金額、上市總市值、other')
})

test('the status line explains an older reading or a waiting day',()=>{
 const res={first_date:'2018-01-02',latest_date:'2026-12-04',reading:completed,pending:null}
 assert.equal(r4Status(res,''),'')
 assert.equal(r4Status(res,'2026-12-04'),'')
 assert.equal(r4Status(res,'2026-12-06'),'2026/12/06 非交易日或尚無判讀，顯示前一交易日')
 assert.equal(r4Status({...res,pending:{date:'2026-12-07',missing:['margin'],reason:'',attempts:1,next_attempt:''}},''),'2026/12/07 判讀待更新：尚缺 上市融資金額')
 assert.equal(r4Status({...res,reading:null},'2017-06-01'),'R4 判讀自 2018/01/02 起提供')
})

test('past notices read as known on the reading date',()=>{
 assert.equal(r4NoticeLine(completed.history.lastReversal),'2026/11/30 發出，鎖定收盤低點 36,033.29，目標 41,438.28：已達標（2026/12/01）')
 assert.equal(r4NoticeLine(completed.history.lastRebreak),'2026/11/27 發出，鎖定收盤低點 36,033.29：一次破底未發生（波段已結案）（2026/12/01）')
 const pending={...completed.history.lastReversal,outcome:{status:'pending',outcomeDate:null,daysToOutcome:null}}
 assert.ok(r4NoticeLine(pending).endsWith('：待定'))
 const hold={noticeId:'hold',stateCode:4,issuedAt:'2026-08-10',eventId:'e',lockedLow:39384.85,lockedLowDate:'2026-07-29',lockedLowKind:'盤中低點',displayEndedAt:null,displayEndReason:null,
  windows:[{tradingDays:30,status:'success',outcomeDate:'2026-09-21',daysToOutcome:30},{tradingDays:60,status:'failure',outcomeDate:'2026-11-06',daysToOutcome:59},{tradingDays:100,status:'pending',outcomeDate:null,daysToOutcome:null}]}
 assert.equal(r4NoticeLine(hold),'2026/08/10 發出，鎖定盤中低點 39,384.85：30日守住（2026/09/21）、60日跌破（2026/11/06）、100日待定')
})

test('the panel shows the completed wave of 12/4 with no lock in force',()=>{
 const html=render({'/market-data/r4?date=2026-12-04':{first_date:'2018-01-02',latest_date:'2026-12-04',reading:completed,pending:null}},'2026-12-04')
 assert.ok(html.includes('href="/api/v1/market-data/r4/export?date=2026-12-04"')&&html.includes('匯出 Excel'),'the export link follows the reading date')
 for(const text of ['R4 崩盤破底反轉判讀','資料日 2026/12/04','前波反轉已達標，反彈後拉回觀察','目前未啟動','無新有效預測','前次已達標結案','<b>25</b>／100（非機率）','有效鎖點 <b>—</b>','本波已結案','已解除／歷史首警','價格轉弱 成立','外資期貨惡化 未成立','歷史首警 2026/10/22','最近解除 2026/12/01（原波反彈重置）','歷史參考，不是有效鎖點','不是發生機率'])
  assert.ok(html.includes(text),text)
 assert.ok(!html.includes('r4-answer active'),'nothing is active on 12/4')
 assert.equal((html.match(/r4-answer off/g)||[]).length,3)
})

test('a reversal and the crash warning can both be in force',()=>{
 const html=render({'/market-data/r4':{first_date:'2018-01-02',latest_date:'2026-11-30',reading:tracking,pending:null}},'')
 for(const text of ['大回檔警報有效；價格反轉追蹤中','警報有效','價格反轉有效','有效鎖點 <b>36,033.29</b>（收盤低點，2026/11/30）'])assert.ok(html.includes(text),text)
 assert.equal((html.match(/r4-answer active/g)||[]).length,2)
})

test('a waiting day keeps the last reading under its own date and names what is missing',()=>{
 const html=render({'/market-data/r4':{first_date:'2018-01-02',latest_date:'2026-12-04',reading:completed,pending:{date:'2026-12-07',missing:['margin','marketCap'],reason:'必要資料未齊',attempts:2,next_attempt:'2026-12-07T13:40:00Z'}}},'')
 assert.ok(html.includes('資料日 2026/12/04'))
 assert.ok(html.includes('2026/12/07 判讀待更新：尚缺 上市融資金額、上市總市值'))
 const unknown={...completed,crashActive:null,risk:{...completed.risk,score:null},r4:{mainReading:'必要資料尚未完整',crash:answer('UNKNOWN',null,'資料不足／待更新'),rebreak:answer('UNKNOWN',null,'資料不足／待更新'),reversal:answer('UNKNOWN',null,'資料不足／待更新'),activeLockedLow:null}}
 const pending=render({'/market-data/r4':{first_date:'2018-01-02',latest_date:'2026-12-04',reading:unknown,pending:null}},'')
 assert.equal((pending.match(/r4-answer unknown/g)||[]).length,3)
 assert.ok(!pending.includes('r4-answer off'),'unknown is never shown as off')
})

test('before the history is imported the panel says so',()=>{
 const html=render({'/market-data/r4':{first_date:null,latest_date:null,reading:null,pending:null}},'')
 assert.ok(html.includes('尚無 R4 判讀'))
})
