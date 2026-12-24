import test from 'node:test'
import assert from 'node:assert/strict'
import {autoPlan,autoLastText,sameDefinition} from '../src/screening-auto.ts'
import {deliverySource,taskAction,taskExcel} from '../src/notifications.ts'

test('what a template waits for, and when it is usually there',()=>{
  assert.deepEqual(autoPlan([{id:'price',name:'日行情',usual:'17:42'},{id:'broker',name:'主力買賣超（每日前 15 大分點）',usual:'20:33'},{id:'branch',name:'區間主力（券商分點明細）',usual:'18:33'}]),
    {list:'日行情（約 17:42）、主力買賣超（約 20:33）、區間主力（約 18:33）',last:'20:33'})
  // A source never seen to arrive may be the last one.
  assert.deepEqual(autoPlan([{id:'price',name:'日行情',usual:'17:42'},{id:'margin',name:'融資融券',usual:''}]),{list:'日行情（約 17:42）、融資融券',last:''})
})

test('what became of the latest day',()=>{
  const last=x=>autoLastText({date:'2026-12-22',state:'run',note:'',run:7,...x})
  assert.deepEqual(last({run_state:'completed',matched:1234}),{text:'12/22 已自動選股，符合 1,234 檔。',run:7,warn:false})
  assert.match(last({run_state:'running'}).text,/執行中/)
  assert.equal(last({run_state:'needs_input'}).warn,true)
  assert.deepEqual(last({run:null}),{text:'12/22 已執行，當時的結果已經不在。',run:0,warn:false})
  assert.deepEqual(last({state:'missing',run:null,note:'主力買賣超 10／40 檔'}),{text:'12/22 沒有執行：資料到隔天 08:30 還沒有到齊（主力買賣超 10／40 檔）。',run:0,warn:true})
  assert.equal(last({state:'error',run:null,note:'群組不在。'}).text,'12/22 沒有執行：群組不在。')
  assert.match(last({state:'before',run:null}).text,/下一個交易日/)
})

test('a template changed in the editor, and one only put in another order',()=>{
  const a={markets:['twse'],condition:{op:'gt',left:{field:'close'}},sort:{field:'close'},watch_group_ids:undefined}
  assert.equal(sameDefinition(a,{sort:{field:'close'},condition:{left:{field:'close'},op:'gt'},markets:['twse'],capital_tiers:null}),true)
  assert.equal(sameDefinition(a,{...a,markets:['twse','tpex']}),false)
  assert.equal(sameDefinition(a,{...a,condition:{op:'lt',left:{field:'close'}}}),false)
})

test('a notification says what it opens',()=>{
  const of=task=>[deliverySource({rule_id:null,rule_name:'',task}),taskAction(task),taskExcel(task)]
  assert.deepEqual(of({kind:'screening',run:7}),['快速選股完成','看結果','/api/v1/screening-runs/7/export?format=xlsx&status=matched&scope=range'])
  assert.deepEqual(of({kind:'screening',run:7,failed:true}),['快速選股沒有完成','看原因',''])
  assert.deepEqual(of({kind:'screening',run:7,stage:'started',screener:3}),['自動選股開始','看進度',''])
  assert.deepEqual(of({kind:'screening',run:0,stage:'skipped',screener:3}),['自動選股沒有執行','看範本',''])
  assert.deepEqual(of({kind:'screening',run:7,stage:'started'}),['快速選股開始','看進度',''])
  assert.deepEqual(of({kind:'disposition',run:0}),['處置股推論','看名單',''])
  assert.deepEqual(of({kind:'backtest',run:9}),['策略回測完成','看結果',''])
  assert.deepEqual(of({kind:'backtest_batch',run:3,rule:8}),['組合回測完成','看結果',''])
  assert.deepEqual(of({kind:'pine_notify',run:5,rule:8}),['Pine 腳本通知完成','看結果','/api/v1/pine-notify/runs/5/export'])
  assert.deepEqual(of({kind:'pine_notify',run:5,rule:8,failed:true}),['Pine 腳本通知沒有完成','看原因',''])
})
