const {readFile,writeFile}=require('node:fs/promises')
const {createHash}=require('node:crypto')
const {executeChart,withPineBrowser}=require('./pine-test-browser.cjs')
const minute=60_000
const digest=value=>createHash('sha256').update(value).digest('hex')

// Price and classified volumes are inputs. Empty rows, POC, VA and every
// imbalance flag must be derived by the engine; none are supplied to the feed.
const revision='7b6a48e1abbb3a15768fdb7978cec09fb3f6e299'
function source(b){
  return `//@version=6
indicator("Footprint parity")
footprint fp = request.footprint(${b.ticksPerRow}, ${b.vaPercent}, ${b.imbalancePercent})
float flags = 0
for [i,row] in fp.rows()
    flags += (row.has_buy_imbalance() ? math.pow(2,2*i) : 0) + (row.has_sell_imbalance() ? math.pow(2,2*i+1) : 0)
plot(fp.rows().size(), "rows")
plot(fp.rows().first().down_price(), "bottom")
plot(fp.rows().last().up_price(), "top")
plot(fp.poc().down_price(), "poc")
plot(fp.vah().up_price(), "vah")
plot(fp.val().down_price(), "val")
plot(fp.buy_volume(), "buy")
plot(fp.sell_volume(), "sell")
plot(fp.delta(), "delta")
plot(flags, "flags")`
}
function requestSource(b,tf){
  return `//@version=6
indicator("Footprint in another timeframe")
footprint fp = request.footprint(${b.ticksPerRow}, ${b.vaPercent}, ${b.imbalancePercent})
float buyVolume = na(fp) ? na : footprint.buy_volume(fp)
float sellVolume = na(fp) ? na : footprint.sell_volume(fp)
[requestedBuy, requestedSell] = request.security(syminfo.tickerid, "${tf}", [buyVolume, sellVolume])
plot(requestedBuy, "buy")
plot(requestedSell, "sell")`
}

async function replayInRequestedContext(page,rows,bars,market,footprints){
  const {symbol,timeframe}=market
  // Each host candle ends at the close of the corresponding TradingView
  // footprint candle. Compare the requested values on the confirmation edge.
  const chart=bars.map(bar=>({...bar,time:bar.closeTime-minute}))
  const chartMarket={...market,timeframe:'1'},feed={symbol,timeframe,bars,footprints}
  const pine=requestSource(rows[0],timeframe),observe={reads:true}
  const replay=await executeChart(page,pine,chart,chartMarket,false,['buy','sell'],[feed],[],'static',{},[],observe)
  const checks=Object.fromEntries(['buy','sell'].map(name=>{
    const check={compared:0,differences:0}
    for(const [i,bar] of chart.entries()){
      const point=replay.plots?.[name]?.[i],expected=rows[i][name]
      check.compared++
      if(point?.time===bar.time&&Number.isFinite(point.value)&&Math.abs(point.value-expected)<=0.00005)continue
      check.differences++
      check.first??={time:bar.time,expected,observed:point?.value??null}
    }
    return [name,check]
  }))
  const chartFeed={symbol,timeframe:'1',bars:chart,
    footprints:footprints.map((footprint,i)=>({...footprint,openTime:chart[i].time}))}
  const both=pine+'\nplot(buyVolume, "chart buys")'
  const limit=await executeChart(page,both,chart,chartMarket,false,[],[chartFeed,feed],[],'static',{},[],observe)
  return {symbol,timeframe,bars:chart.length,source_sha256:digest(pine),status:replay.status,
    reads:replay.reads,checks,...(replay.message&&{message:replay.message}),
    both:{source_sha256:digest(both),status:limit.status,prepared:limit.prepared,rendered:limit.rendered,
      reads:limit.reads,message:limit.message}}
}
async function main(){
  const [file,dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass the upstream request-footprint-tv.fixture.json, preview build and report path.')
  const raw=(await readFile(file,'utf8')).replaceAll('\r\n','\n')
  const reference_sha256=digest(raw)
  if(reference_sha256!=='11e1db85cb1fdf5c67e6b7efd54ff53ff538f4baefb936ed14321a17cd748ba4')throw Error('Unexpected reference file')
  const all=JSON.parse(raw),captures=[],requested=[]
  await withPineBrowser(dist,async(page,hash)=>{
    for(const [asset,tf] of Object.entries({btc:60,eth:15,sol:5})){
      const rows=all.filter(b=>b.symbol===asset).sort((a,b)=>a.t-b.t)
      const script=source(rows[0]), ticker=asset.toUpperCase()+'USDT',symbol='BINANCE:'+ticker
      const market={symbol,timeframe:String(tf),symbolInfo:{ticker,tickerid:symbol,prefix:'BINANCE',mintick:rows[0].mintick,
        session:'24x7',timezone:'Etc/UTC',type:'crypto',currency:'USDT',basecurrency:asset.toUpperCase()}}
      const bars=rows.map(b=>({time:b.t,closeTime:b.t+tf*60_000,open:b.low,high:b.high,low:b.low,close:b.high,volume:b.buy+b.sell}))
      const footprints=rows.map(b=>({openTime:b.t,levels:b.rows.filter(([,buy,sell])=>buy+sell>0)
        .map(([price,buyVolume,sellVolume])=>({price,buyVolume,sellVolume}))}))
      const names=['rows','bottom','top','poc','vah','val','buy','sell','delta','flags']
      const run=await executeChart(page,script,bars,market,false,names,[{symbol,timeframe:String(tf),bars,footprints}])
      const checks=Object.fromEntries(names.map(k=>[k,{compared:0,differences:0}]))
      for(const [i,b] of rows.entries()){
        if(source(b)!==script||b.rows.length>26)throw Error('Mixed study settings or flags exceed exact integer range')
        const values=[b.rows.length,b.rows[0][0],b.rows.at(-1)[0]+b.ticksPerRow*b.mintick,b.poc,b.vah,b.val,b.buy,b.sell,b.buy-b.sell,
          b.rows.reduce((n,[,,,buy,sell],j)=>n+buy*2**(2*j)+sell*2**(2*j+1),0)]
        for(const [j,k] of names.entries()){
          const metric=checks[k],expect=values[j],point=run.plots?.[k]?.[i]
          const tolerance=['buy','sell','delta'].includes(k)?0.00005:['flags','rows'].includes(k)?0:1e-8
          metric.compared++
          if(point?.time===b.t && Number.isFinite(point.value) && Math.abs(point.value-expect)<=tolerance)continue
          metric.differences++
          metric.first??={time:b.t,expected:expect,actual:point?.value??null,case:b.why}
        }
      }
      captures.push({script:asset,market:symbol,timeframe:tf,bars:bars.length,status:run.status,...(run.message&&{message:run.message}),checks})
      requested.push(await replayInRequestedContext(page,rows,bars,market,footprints))
    }
    const metrics=captures.flatMap(c=>Object.values(c.checks))
    const requestedChecks=requested.flatMap(c=>Object.values(c.checks))
    const report={source:'https://github.com/LuxAlgo/PineTS/blob/'+revision+'/tests/namespaces/request-footprint-tv.test.ts',
      reference_sha256,runtime_sha256:hash,inputs:'Nonempty classified volume by row and candle low/high. Trade classification is outside this comparison.',
      comparisons:metrics.reduce((n,m)=>n+m.compared,0),differences:metrics.reduce((n,m)=>n+m.differences,0),captures,
      requestedContext:{reference:'https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#requesting-footprints-on-other-datasets',
        comparisons:requestedChecks.reduce((n,m)=>n+m.compared,0),differences:requestedChecks.reduce((n,m)=>n+m.differences,0),runs:requested}}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log({comparisons:report.comparisons,differences:report.differences,
      requested:report.requestedContext.comparisons,requestedDifferences:report.requestedContext.differences})
    const {assertParityReport}=await import('../../scripts/pine-coverage.mjs')
    assertParityReport('footprint',report,hash)
  })
}
main().catch(e=>{console.error(e);process.exitCode=1})
