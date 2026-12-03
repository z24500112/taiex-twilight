import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {valueText,fieldLabel,fieldUnit,publicText,UNKNOWN_DEFINITION} from '../src/display.ts'
const metadata=JSON.parse(fs.readFileSync(new URL('../../internal/provider/display_metadata.json',import.meta.url),'utf8'))
const dataset=id=>({id,display:metadata[id]})
test('all registered datasets and documented columns have Chinese definitions',()=>{
 const catalog=fs.readFileSync(new URL('../../internal/provider/catalog.go',import.meta.url),'utf8')
 for(const [,id] of catalog.matchAll(/ID: "(Taiwan\w+)"/g)){
  assert.ok(metadata[id],id)
  for(const [key,f] of Object.entries(metadata[id].fields)){
   assert.match(f.label,/[\u3400-\u9fff]/,id+':'+key)
   assert.doesNotMatch(f.label,/FinMind|Sponsor|Backer|\b[A-Za-z_]+\b/,id+':'+key)
  }
 }
})
test('institutional categories and amount/share units are dataset specific',()=>{
 const d=dataset('TaiwanStockInstitutionalInvestorsBuySell')
 assert.equal(valueText(d,'name','Foreign_Investor'),'外資')
 assert.equal(valueText(d,'name','Foreign_Dealer_Self'),'外資自營商')
 assert.equal(valueText(d,'name','Dealer_self'),'自營商自行買賣')
 assert.equal(valueText(d,'name','Dealer'),'自營商（合併）')
 assert.equal(fieldUnit(d,'buy'),'股')
 assert.equal(fieldUnit(dataset('TaiwanStockTotalInstitutionalInvestors'),'buy'),'元')
 assert.equal(fieldLabel(dataset('TaiwanStockPrice'),'spread'),'漲跌價差')
 assert.equal(fieldUnit(dataset('TaiwanStockPrice'),'spread'),'元')
 assert.equal(valueText(d,'buy',0),'0');assert.equal(valueText(d,'buy',-1000),'-1,000');assert.equal(valueText(d,'buy',null),'—')
})
test('financial original Chinese name wins, percentages and EPS keep actual units',()=>{
 const d=dataset('TaiwanStockFinancialStatements')
 assert.equal(valueText(d,'type','Revenue',{origin_name:'淨收益',type:'Revenue'}),'淨收益')
 assert.equal(fieldUnit(d,'value',{type:'EPS'}),'元／股')
 assert.equal(fieldUnit(dataset('TaiwanStockBalanceSheet'),'value',{type:'CurrentAssets_per'}),'%')
 assert.equal(valueText(d,'type','BrandNewAccount',{origin_name:'其他金融資產',type:'BrandNewAccount'}),'其他金融資產')
 assert.equal(valueText(d,'type','BrandNewAccount',{}),UNKNOWN_DEFINITION)
})
test('identifiers, holding ranges and enum unknowns do not leak raw values',()=>{
 const d=dataset('TaiwanStockActiveETFHolding')
 assert.equal(valueText(d,'stock_id','00980A'),'00980A')
 assert.equal(valueText(d,'asset_type','stock'),'股票')
 assert.equal(valueText(d,'asset_type','new_asset'),UNKNOWN_DEFINITION)
 assert.equal(valueText(d,'currency','TWD'),'新台幣')
 assert.equal(fieldUnit(d,'shares',{asset_type:'stock'}),'股')
 assert.equal(fieldUnit(d,'shares',{asset_type:'futures'}),'口')
 assert.equal(fieldUnit(d,'market_value',{currency:'TWD'}),'新台幣元')
 assert.equal(fieldLabel(d,'new_column'),UNKNOWN_DEFINITION)
 assert.equal(valueText(d,'new_column','raw_english'),UNKNOWN_DEFINITION)
 const hold=dataset('TaiwanStockHoldingSharesPer')
 assert.equal(valueText(hold,'HoldingSharesLevel','total'),'合計')
 assert.equal(valueText(hold,'HoldingSharesLevel','more than 1,000,001'),'1,000,001 股以上')
 assert.equal(valueText(hold,'HoldingSharesLevel','1-999'),'1～999 股')
 assert.equal(valueText(dataset('TaiwanStockPriceTick'),'TickType',0),'無法判定內外盤')
})
test('public display removes deployment/provider terms without changing raw identifiers',()=>{
 const raw='FinMind Sponsor 本機 TaiwanStockPrice finmind-15-v2-confirmed-no-trades'
 assert.doesNotMatch(publicText(raw),/FinMind|Sponsor|本機|TaiwanStockPrice|finmind-/i)
 assert.match(publicText(raw),/日行情/)
 assert.equal(raw,'FinMind Sponsor 本機 TaiwanStockPrice finmind-15-v2-confirmed-no-trades')
})
