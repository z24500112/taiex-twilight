import {test} from 'node:test'
import assert from 'node:assert/strict'
import {fieldChoices,markedParts,searchTerms,constantChoice} from '../src/field-search.ts'

const fields=[
  {id:'close',name:'收盤價',group:'價格與量能'},
  {id:'volume_lots',name:'成交張數',group:'價格與量能'},
  {id:'change_rate',name:'來源當日漲跌幅',group:'價格與量能'},
  {id:'position_return',name:'持有報酬率',group:'持有部位',disabled:true,position:true},
  {id:'sma',name:'簡單移動平均線 SMA',group:'技術指標'},
  {id:'k',name:'隨機指標 K',group:'技術指標'},
  {id:'dif',name:'快慢指數均線差 DIF',group:'技術指標'},
  {id:'rsi',name:'相對強弱指標 RSI',group:'技術指標'},
  {id:'foreign_net_lots5',name:'外資（含外資自營）近5日淨買賣超（張）',group:'法人與主力'},
  {id:'foreign_net_lots20',name:'外資（含外資自營）近20日淨買賣超（張）',group:'法人與主力'},
  {id:'trust_net_lots5',name:'投信近5日淨買賣超（張）',group:'法人與主力'},
  {id:'broker_interval_whole_lots20',name:'區間主力近20日淨買超（整張累計，張）',group:'籌碼整張累計',screen_only:true,disabled:true},
]
const ids=(q)=>fieldChoices(fields,q).map(c=>c.id)

test('an empty query lists the fixed value first, then every field in catalogue order',()=>{
  assert.deepEqual(ids(''),[constantChoice,...fields.map(f=>f.id)])
  assert.deepEqual(ids('   '),ids(''))
})

test('the fields of a group stay together even when the catalogue adds more later',()=>{
  const later=[...fields,{id:'foreign_trust_capital5',name:'外資＋投信近5日買超占股本（外投本比）',group:'法人與主力'}]
  const all=fieldChoices(later,'')
  assert.deepEqual(all.map(c=>c.group??'').filter((g,i,a)=>g!==a[i-1]),['','價格與量能','持有部位','技術指標','法人與主力','籌碼整張累計'])
  assert.deepEqual(fieldChoices(later,'外資 5日').map(c=>c.id),['foreign_net_lots5','foreign_trust_capital5'])
})

test('every word must match the name, the group or the id',()=>{
  assert.deepEqual(ids('外資'),['foreign_net_lots5','foreign_net_lots20'])
  assert.deepEqual(ids('外資 5日'),['foreign_net_lots5'])
  assert.deepEqual(ids('5日 外資'),['foreign_net_lots5'])
  assert.deepEqual(ids('技術指標 rsi'),['rsi'])
  assert.deepEqual(ids('foreign_net'),['foreign_net_lots5','foreign_net_lots20'])
  assert.deepEqual(ids('不存在的欄位'),[])
})

test('case and full-width forms are ignored',()=>{
  assert.deepEqual(ids('Rsi'),['rsi'])
  assert.deepEqual(ids('ＲＳＩ'),['rsi'])
  assert.deepEqual(ids('近５日 投信'),['trust_net_lots5'])
})

test('common trading words find fields named another way',()=>{
  assert.deepEqual(ids('KD'),['k'])
  assert.deepEqual(ids('macd'),['dif'])
  assert.deepEqual(ids('漲幅'),['change_rate'])
  assert.deepEqual(ids('均線'),['sma','dif'])
  assert.deepEqual(ids('常數'),[constantChoice])
  assert.ok(ids('量').includes('volume_lots'))
})

test('fields that cannot be chosen stay listed with their reason',()=>{
  const [held]=fieldChoices(fields,'持有報酬')
  assert.deepEqual(held,{id:'position_return',name:'持有報酬率',group:'持有部位',note:'（僅停利、停損條件）',disabled:true})
  assert.deepEqual(fieldChoices(fields,'僅快速選股').map(c=>[c.id,c.note]),[['broker_interval_whole_lots20','（僅快速選股）']])
})

test('matched words are marked in the shown name',()=>{
  assert.deepEqual(markedParts('外資（含外資自營）近5日',searchTerms('外資 5日')),[
    {text:'外資',mark:true},{text:'（含',mark:false},{text:'外資',mark:true},{text:'自營）近',mark:false},{text:'5日',mark:true}])
  assert.deepEqual(markedParts('相對強弱指標 RSI',searchTerms('rsi')),[{text:'相對強弱指標 ',mark:false},{text:'RSI',mark:true}])
  assert.deepEqual(markedParts('收盤價',[]),[{text:'收盤價',mark:false}])
})
