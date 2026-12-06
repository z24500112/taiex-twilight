import {test} from 'node:test'
import assert from 'node:assert/strict'
import {cleanMarker, draftError, draftOf, mailState, newDraft, parseSymbols, phraseRows, runActive, runKind, runState, sameDraft, toggleMarker, universeError}
  from '../src/pine-notify.ts'
import {navigationForCapabilities} from '../src/navigation.ts'

const script='//@version=6\nindicator("通知")\nplot(close)'

test('the notification page is in the research menu, after the screener, for every member', ()=>{
  for (const capabilities of [{}, {manage_data:true,manage_members:true,manage_sources:true}]) {
    const items=navigationForCapabilities(capabilities).find(group=>group.id==='afterhours').items
    const at=items.findIndex(item=>item.id==='pine-notify')
    assert.deepEqual(items[at],{id:'pine-notify',icon:'bell',label:'Pine 腳本通知'})
    assert.equal(items[at-1].id,'screeners')
  }
})

test('a notification is saved only as a v6 indicator with a scope', ()=>{
  const draft={...newDraft(),source:script}
  assert.equal(draftError(draft),'')
  assert.equal(draftError({...draft,name:'  '}),'請填寫通知名稱')
  assert.equal(draftError({...draft,name:'長'.repeat(61)}),'通知名稱最多 60 個字')
  assert.equal(draftError({...draft,source:' '}),'請貼上 Pine Script 原始碼')
  assert.match(draftError({...draft,source:'//@version=5\nindicator("x")'}),/version=6/)
  assert.match(draftError({...draft,source:'indicator("x")'}),/version=6/)
  assert.match(draftError({...draft,source:'//@version=6\nstrategy("x")'}),/只接受指標/)
  assert.match(draftError({...draft,source:'// @version = 6 \r\n  library("x")'}),/只接受指標/)
  assert.equal(draftError({...draft,universe:{...draft.universe,markets:[]}}),'請至少選擇一個市場')
  // Switched on, it needs something to look for.
  assert.match(draftError({...draft,enabled:true}),/至少勾選一個/)
  assert.equal(draftError({...draft,enabled:true,markers:['進多']}),'')
  assert.equal(draftError({...draft,enabled:true,notify_all:true}),'')
  assert.equal(universeError({markets:['twse'],symbols:[],include_etf:false,watch_only:true,watch_group_ids:[]}),'請至少選擇一個自選群組')
  assert.equal(universeError({markets:['twse'],symbols:[],include_etf:false,watch_only:true}),'')
  assert.equal(universeError({markets:['twse'],symbols:['1234567890123'],include_etf:false,watch_only:false}),'股票代號不正確')
})

test('stock codes and phrases are tidied as they are typed', ()=>{
  assert.deepEqual(parseSymbols(' 2330,2317，2330  00631l、6488\n'),['2330','2317','00631L','6488'])
  assert.deepEqual(parseSymbols('  '),[])
  assert.equal(cleanMarker('  帶量\n主攻  '),'帶量 主攻')
  assert.equal(cleanMarker('長'.repeat(120)).length,100)
  assert.deepEqual(toggleMarker(['進多'],' 帶量主攻 ',true),['進多','帶量主攻'])
  assert.deepEqual(toggleMarker(['進多','帶量主攻'],'進多',true),['帶量主攻','進多'])
  assert.deepEqual(toggleMarker(['進多','帶量主攻'],'進多',false),['帶量主攻'])
  assert.deepEqual(toggleMarker(['進多'],'  ',true),['進多'])
})

test('unsaved edits are told from the saved notification', ()=>{
  const saved={id:3,armed_at:null,analysis_state:'done',analysis:null,last_run:null,...newDraft(),source:script,
    universe:{markets:['twse'],symbols:[],include_etf:false,watch_only:false,capital_tiers:[]}}
  const draft=draftOf(saved)
  assert.equal('id' in draft,false)
  assert.equal(sameDraft(saved,draft),true)
  // An empty tier list and no tier list are the same scope.
  assert.equal(sameDraft(draft,{...draft,universe:{...draft.universe,capital_tiers:undefined}}),true)
  assert.equal(sameDraft(draft,{...draft,markers:['進多']}),false)
  assert.equal(sameDraft(draft,{...draft,universe:{...draft.universe,watch_only:true}}),false)
  // Groups chosen and then the watch list switched off are not kept.
  assert.equal(sameDraft(draft,{...draft,universe:{...draft.universe,watch_group_ids:[4]}}),true)
  draft.universe.markets.push('tpex')
  assert.deepEqual(saved.universe.markets,['twse'])
})

test('the checklist is the script\'s phrases, then the member\'s own keywords', ()=>{
  const analysis={sinks:2,dynamic:true,candidates:[
    {text:'帶量主攻',kinds:['label'],lines:[57],dynamic:false},{text:'分數:',kinds:['label'],lines:[69],dynamic:true},{text:'金叉',kinds:['shape'],lines:[107],dynamic:false}]}
  const seen=[{text:'帶量主攻',stocks:12},{text:'【綜合】進多｜分數:25.0',stocks:3},{text:'分數:31.5',stocks:5}]
  const rows=phraseRows(analysis,seen,['金叉','進多','自訂'])
  assert.deepEqual(rows.map(row=>[row.text,row.from,row.checked,row.stocks]),[
    ['帶量主攻','script',false,12],
    // A phrase counts the stocks of the lines that contain it.
    ['分數:','script',false,5],
    ['金叉','script',true,0],
    ['進多','custom',true,3],
    ['自訂','custom',true,0]])
  assert.deepEqual(rows[1].kinds,['label'])
  assert.equal(rows[1].dynamic,true)
  // Before any run there is nothing to count.
  assert.equal(phraseRows(analysis,[],[])[0].stocks,undefined)
  // A script not read yet still lists the keywords already chosen.
  assert.deepEqual(phraseRows(null,[],['進多']).map(row=>row.text),['進多'])
})

test('a run is described by where it stands', ()=>{
  const run={id:1,rule_id:1,trading_date:'2026-12-04',origin:'schedule',state:'queued',sample:0,total:0,done:0,hits:0,errors:0,error:'',
    send_mail:true,mail_state:'pending',mail_error:'',mailed_to:'',mailed_at:null,created_at:'',started_at:null,completed_at:null}
  assert.equal(runState(run),'排隊中')
  assert.equal(runActive(run),true)
  assert.equal(mailState(run),'完成後寄出')
  assert.equal(runKind(run),'每日排程')
  assert.equal(runState({...run,state:'running'}),'準備股票清單')
  assert.equal(runState({...run,state:'running',total:2354,done:118}),'計算中 118／2354（5%）')
  assert.equal(runState({...run,state:'completed',hits:7}),'7 檔符合')
  assert.equal(runState({...run,state:'completed',hits:7,errors:2}),'7 檔符合，2 檔失敗')
  assert.equal(runState({...run,state:'failed'}),'執行失敗')
  assert.equal(runState({...run,state:'cancelled'}),'已取消')
  assert.equal(runActive({...run,state:'completed'}),false)
  assert.equal(runActive(null),false)
  assert.equal(runKind({...run,origin:'manual'}),'手動執行')
  assert.equal(runKind({...run,origin:'manual',sample:20}),'抽樣試跑 20 檔')
  const done={...run,state:'completed'}
  assert.equal(mailState({...done,mail_state:'sent',mailed_to:'a@example.com'}),'已寄到 a@example.com')
  assert.equal(mailState({...done,mail_state:'failed',mail_error:'無法寄送：帳號沒有已驗證的 Email'}),'寄送失敗：無法寄送：帳號沒有已驗證的 Email')
  assert.equal(mailState({...done,mail_state:'skipped'}),'沒有符合的股票，未寄信')
  assert.equal(mailState({...done,mail_state:'skipped',send_mail:false}),'未寄信')
  assert.equal(mailState({...run,state:'running',send_mail:false}),'不寄信')
})
