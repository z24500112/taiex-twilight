const {readFile,writeFile}=require('node:fs/promises')
const {createHash}=require('node:crypto')
const assert=require('node:assert/strict')
const path=require('node:path')
const {executeChart,withPineBrowser}=require('./pine-test-browser.cjs')
const {messagesFromCSV,parseLogs,pineMessages,sameValue}=require('./pine-logs.cjs')

function comparePercentCommission(ref,actual){
  const values=(capture,row)=>row?.[capture.header.indexOf('closed_now')]?.split(';').filter(Boolean).map(s=>s.split(':'))??[]
  const entryKeys=new Set(), liquidated=new Set(), fees=new Set()
  const result={rate:0.02,compared:0,shorts:0,longs:0,marginCalls:0,partialCloses:0,marginRemainders:0,distinct:0,
    differences:0,maxError:0,profitDifferences:0,maxProfitError:0}
  for(const [time,row] of ref.rows){
    const want=values(ref,row), got=values(actual,actual.rows.get(time))
    if(got.length!==want.length)result.differences++
    for(const [i,trade] of want.entries()){
      const [entry,exit,comment,,,size,profit,commission,entryBar,exitBar]=trade
      const fee=Number(commission), local=got[i]
      const error=Math.abs(fee-Number(local?.[7]))
      const profitError=Math.abs(Number(profit)-Number(local?.[6]))
      result.compared++
      if(Number(size)<0)result.shorts++
      if(Number(size)>0)result.longs++
      const key=entry+':'+entryBar
      if(comment==='Margin call'){
        result.marginCalls++
        liquidated.add(key)
      }else if(liquidated.has(key))result.marginRemainders++
      if(entryKeys.has(key))result.partialCloses++
      entryKeys.add(key)
      fees.add(fee)
      if(Number.isFinite(error))result.maxError=Math.max(result.maxError,error)
      if(Number.isFinite(profitError))result.maxProfitError=Math.max(result.maxProfitError,profitError)
      if(!(profitError<=3e-10)){
        result.profitDifferences++
        result.firstProfit??={time,entry,exit,entryBar,exitBar,reference:profit,local:local?.[6]??null}
      }
      if(fee>0 && error<=3e-10 && local?.[0]===entry && local[1]===exit && local[8]===entryBar && local[9]===exitBar)continue
      result.differences++
      result.first??={time,entry,exit,entryBar,exitBar,reference:fee,local:local?.[7]??null}
    }
  }
  result.distinct=fees.size
  return result
}

async function main(){
  const [dir,dist,output]=process.argv.slice(2)
  const base='v6/golden/harness_v6_strategy',script=base+'.pine',reference=base+'.BTCUSDT.1.log'
  const [source,csv]=await Promise.all([script,reference].map(async f=>(await readFile(path.join(dir,f),'utf8')).replaceAll('\r\n','\n')))
  assert.match(source,/commission_type\s*=\s*strategy\.commission\.percent,\s*commission_value\s*=\s*0\.02\b/)
  const ref=parseLogs(messagesFromCSV(csv))
  const bars=[...ref.rows.values()].map((r,i)=>{
    const [time,open,high,low,close,volume,index]=r.slice(0,7).map(Number)
    assert.equal(i,index)
    return {time,open,high,low,close,volume,closeTime:time+60000}
  })
  const market={symbol:ref.meta.tickerid,timeframe:'1',symbolInfo:{...ref.meta,ticker:'BTCUSDT',prefix:'BINANCE',session:'24x7',
    mintick:Number(ref.meta.mintick),mincontract:Number(ref.meta.mincontract),pointvalue:Number(ref.meta.pointvalue)}}
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const run=await executeChart(page,source,bars,market,false,[],[],[],'static',{},[],{logs:true})
    const messages=pineMessages(run.logs,/^OPS(?:HEAD)?\|/)
    const actual=parseLogs(messages),checks={}
    for(const [idx,field] of ref.header.entries()){
      const result=checks[field]={compared:0,differences:0}
      const j=actual.header.indexOf(field)
      for(const [time,row] of ref.rows){
        const got=actual.rows.get(time)?.[j]
        result.compared++
        if(sameValue(got,row[idx]))continue
        result.differences++
        result.first??={time,bar:Number(row[6]),expected:row[idx],actual:got??null}
      }
    }
    const net=ref.header.indexOf('netprofit'),actualNet=actual.header.indexOf('netprofit')
    const change=checks.netprofit_change={compared:0,differences:0,maxError:0}
    let previous
    for(const [time,row] of ref.rows){
      const expected=Number(row[net]),observed=Number(actual.rows.get(time)?.[actualNet])
      if(previous){
        const diff=Math.abs((expected-previous.expected)-(observed-previous.observed))
        change.compared++
        change.maxError=Math.max(change.maxError,diff)
        // The capture serializes up to ten decimal places per observation.
        if(!Number.isFinite(diff)||diff>3e-10){
          change.differences++
          change.first??={time,expected:expected-previous.expected,actual:observed-previous.observed}
        }
      }
      previous={expected,observed}
    }
    const rows=[...ref.rows.values()]
    const trades=rows.flatMap(row=>row.at(-1)?row.at(-1).split(';'):[])
    const digest=s=>createHash('sha256').update(s).digest('hex')
    const fields=Object.values(checks)
    const commissionPercent=comparePercentCommission(ref,actual)
    const report={runtime_sha256,source:'https://github.com/be-thomas/OpenPineScript/tree/a796015632c9b1120fe55f285616adbb924f754e/conformance',
      comparisons:fields.reduce((sum,m)=>sum+m.compared,0),differences:fields.reduce((sum,m)=>sum+m.differences,0),
      captures:[{version:6,script,reference,bars:bars.length,status:run.status,message:run.message,
        headerExact:ref.header.join(',')===actual.header.join(','),loggedBars:actual.rows.size,closedTrades:trades.length,
        liquidations:trades.filter(t=>t.split(':')[2]==='Margin call').length,
        liquidationPrices:rows.filter(row=>Number.isFinite(Number(row[ref.header.indexOf('margin_liquidation_price')]))).length,
        source_sha256:digest(source),reference_sha256:digest(csv),commissionPercent,checks}]}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(run.status,actual.rows.size,report.comparisons,report.differences)
    console.log(JSON.stringify(commissionPercent))
    for(const [field,m] of Object.entries(checks))if(m.differences)console.log(field,m.differences,m.first)
    if(report.differences || commissionPercent.differences || commissionPercent.profitDifferences || run.status!=='model')process.exitCode=1
  })
}
main().catch(e=>{console.error(e);process.exitCode=1})
