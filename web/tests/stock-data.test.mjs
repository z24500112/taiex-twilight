import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {datasetSection,defaultDataset,defaultRange,rangeStart,financialMatrix,monthlyRevenue,seriesGroups,lotsText} from '../src/stock-data.ts'
const catalog=fs.readFileSync(new URL('../../internal/provider/catalog.go',import.meta.url),'utf8')
const metadata=JSON.parse(fs.readFileSync(new URL('../../internal/provider/display_metadata.json',import.meta.url),'utf8'))
test('each existing dataset has exactly one section and each default belongs there',()=>{
 let count=0
 for(const line of catalog.split('\n')){const id=line.match(/ID: "(Taiwan\w+)"/)?.[1],group=line.match(/Group: "([^"]+)"/)?.[1];if(!id||!group)continue;count++;const section=datasetSection({id,group});assert.ok(Object.keys(defaultDataset).includes(section));if(Object.values(defaultDataset).includes(id))assert.equal(defaultDataset[section],id)}
 assert.equal(count,[...catalog.matchAll(/ID: "(Taiwan\w+)"/g)].length);assert.ok(count>0);assert.equal(datasetSection({id:'TaiwanStockBrokerDailyConcentration',group:'籌碼'}),'chips')
})
test('range and signed lot display preserve boundaries and zeros',()=>{
 assert.equal(rangeStart('2026-05-31','3m'),'2026-02-28');assert.equal(rangeStart('2024-02-29','1y'),'2023-02-28');assert.equal(defaultRange({group:'財務與營收'}),'5y');assert.equal(lotsText(null),'—');assert.equal(lotsText(0),'0');assert.equal(lotsText(-1234.567),'-1,234.567')
})
test('financial matrix keeps each period, origin, null and YTD independently',()=>{
 const id='TaiwanStockCashFlowsStatement',rows=[{date:'2026-03-31',type:'CashFlowsFromOperatingActivities',origin_name:'營業現金流',value:100},{date:'2026-06-30',type:'CashFlowsFromOperatingActivities',origin_name:'營業現金流',value:350},{date:'2026-06-30',type:'CashFlowsFromOperatingActivities',origin_name:'其他業別項目',value:0}]
 const m=financialMatrix(rows,{id,display:metadata[id]});assert.equal(m.subjects.length,2);assert.deepEqual(m.periods,['2026-06-30','2026-03-31']);const s=m.subjects.find(s=>s.label==='營業現金流');assert.equal(s.values['2026-06-30'],350);assert.equal(s.values['2026-03-31'],100)
})
test('revenue growth uses matching months and does not sum duplicate revisions',()=>{
 const rows=[{revenue_year:2025,revenue_month:1,revenue:100},{revenue_year:2025,revenue_month:12,revenue:200},{revenue_year:2026,revenue_month:1,revenue:250,_revision:1},{revenue_year:2026,revenue_month:1,revenue:300,_revision:2},{revenue_year:2026,revenue_month:2,revenue:0},{revenue_year:2026,revenue_month:3,revenue:100}]
 const r=monthlyRevenue(rows);assert.equal(r[2].revenue,300);assert.equal(r[2].mom,50);assert.equal(r[2].yoy,200);assert.equal(r[3].mom,-100);assert.equal(r[4].mom,null);assert.equal(r[0].yoy,null)
})
test('holding levels and market indices do not share or sum incompatible series',()=>{
 const d={id:'TaiwanStockHoldingSharesPer',keys:['date','stock_id','HoldingSharesLevel'],display:metadata.TaiwanStockHoldingSharesPer};const r=seriesGroups([{date:'2026-11-01',stock_id:'2330',HoldingSharesLevel:'1-999',percent:2},{date:'2026-11-01',stock_id:'2330',HoldingSharesLevel:'total',percent:100}],d);assert.equal(r.length,2)
 assert.equal(seriesGroups([{date:'2026-11-01',stock_id:'TAIEX',price:1},{date:'2026-11-01',stock_id:'TPEx',price:2}],{id:'TaiwanStockTotalReturnIndex',market_wide:true}).length,2)
})
