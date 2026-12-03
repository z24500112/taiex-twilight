// Compare the logs emitted by the unmodified scripts to TradingView's Pine Logs.
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {createHash} = require('node:crypto')
const {withPineBrowser,executeChart,replayInputs} = require('./pine-test-browser.cjs')
const {replayNativeNumeric}=require('./pine-native-numeric.cjs')

const {parseLogs,messagesFromCSV,pineMessages,sameValue} = require('./pine-logs.cjs')
const colorReference=require('../../pine-color-reference.json')
const matrixReferencePath='tests/namespaces/matrix/matrix-submatrix-defaults-concat-return.test.ts'
const matrixRevision='7b6a48e1abbb3a15768fdb7978cec09fb3f6e299'
const matrixReferenceUrl='https://github.com/LuxAlgo/PineTS/blob/'+matrixRevision+'/'+matrixReferencePath

async function compareMatrixDefaults(page,fixturePath){
  const fixture=(await readFile(fixturePath,'utf8')).replaceAll('\r\n','\n')
  const source=/pineTS\.run\(`(\/\/@version=5[\s\S]*?)`\);/.exec(fixture)?.[1]
  if(!source)throw Error('Missing original Pine v5 matrix script')
  // The capture's matrix inputs are all literals in the script.
  const expected={f9:2,f9c:4,g1:4,g2:4,g3:7,g4:99,g5:2}
  const week=7*86400000
  const bars=Array.from({length:4},(_,index)=>{
    const time=Date.UTC(2019,5,3)+index*week
    return {time,closeTime:time+week,open:1,high:1,low:1,close:1,volume:1}
  })
  const symbol='BINANCE:BTCUSDC'
  const market={symbol,timeframe:'1W',symbolInfo:{ticker:'BTCUSDC',tickerid:symbol,prefix:'BINANCE',type:'crypto',
    currency:'USDC',basecurrency:'BTC',timezone:'Etc/UTC',session:'24x7',mintick:0.01}}
  const run=await executeChart(page,source,bars,market,false,Object.keys(expected))
  const checks=Object.fromEntries(Object.entries(expected).map(([name,value])=>{
    const points=run.plots?.[name]??[]
    const differences=bars.filter((bar,i)=>points[i]?.time!==bar.time || points[i].value!==value).length
    return [name,{expected:value,compared:points.length,differences}]
  }))
  return {version:5,bars:bars.length,inputs:'constant matrices in the source',reference:matrixReferenceUrl,status:run.status,
    source_sha256:createHash('sha256').update(source).digest('hex'),
    reference_sha256:createHash('sha256').update(fixture).digest('hex'),
    comparisons:Object.values(checks).reduce((n,c)=>n+c.compared,0),checks}
}

async function compareUnusedArrayRead(page,directory,minuteBars,market){
  const bars=aggregate(minuteBars,5).slice(0,16)
  const chart={...market,timeframe:'5'}
  const folder='v5/parity/parse_errors/'
  const reference='https://github.com/be-thomas/OpenPineScript/blob/a796015632c9b1120fe55f285616adbb924f754e/conformance/'
  const executions=[]
  for(const [name,used] of [['pe6_array_get_out_of_bounds',false],['pe6b_array_get_out_of_bounds_used',true]]){
    const script=folder+name+'.pine', screenshot=folder+name+'.png'
    const [raw,image]=await Promise.all([readFile(path.join(directory,script),'utf8'),readFile(path.join(directory,screenshot))])
    const source=raw.replaceAll('\r\n','\n')
    // Index 10 is the first possible failure with the literal inputs of the script.
    const visibleBars=used?bars.slice(0,10):bars
    const before=await executeChart(page,source,visibleBars,chart,false,[],[],[],'static',{},[],{series:true})
    const points=before.series?.[0]??[]
    const differences=visibleBars.filter((bar,i)=>points[i]?.time!==bar.time || points[i].value!==(used?0:bar.close)).length
    const triggered=used?await executeChart(page,source,bars.slice(0,11),chart):null
    executions.push({script,reference:reference+screenshot,source_sha256:createHash('sha256').update(source).digest('hex'),
      reference_sha256:createHash('sha256').update(image).digest('hex'),status:before.status,compared:points.length,differences,
      ...(triggered&&{errorReference:{code:'RE10045',bar:10,index:5,size:3},triggered:{bars:11,...triggered}})})
  }
  return {version:5,timeframe:'5',symbol:market.symbol,bars:bars.length,
    inputs:'aggregated OHLCV from the v5 language capture; array and index are fixed in the source',executions}
}

async function checkPalette(page,version,bars,market){
  const {table,literal,blueReference,...palette}=colorReference.versions[version]
  const colors={...colorReference.shared,...palette}
  const titles=Object.keys(colors)
  const source=[
    '//@version='+version,
    'indicator("Constant color equivalence")',
    ...titles.map(name=>{
      // Compare all four channels against the exact six-digit literal in
      // the official palette. The original capture separately verifies RGB.
      const components=['r','g','b','t'].map(c=>'color.'+c+'(color.'+name+') == color.'+c+'(#'+colors[name]+')')
      return 'plot('+components.join(' and ')+' and color.t(color.'+name+') == 0 ? 1 : 0, "'+name+'")'
    }),
  ].join('\n')
  const run=await executeChart(page,source,bars,market,false,titles)
  const checks={}
  for(const [name,hex] of Object.entries(colors)){
    const points=run.plots?.[name]
    const compared=points?.length??0
    const differences=bars.filter((b,i)=>points?.[i]?.time!==b.time || points[i].value!==1).length
    checks[name]={hex,compared,differences}
  }
  return {table,literal,blueReference,source_sha256:createHash('sha256').update(source).digest('hex'),status:run.status,checks}
}

// A constant has one value for its language version. Check the color channels
// separately so missing transparency observations cannot certify an RGBA value.
function compareColors(reference,actual,rows) {
  const colors={}
  for (const [index,title] of reference.header.entries()) {
    const match=/^(rgb|t|ct)\[([a-z;]+)\]$/.exec(title)
    if(!match)continue
    const key=match[1]==='rgb'?'rgb':'transparency'
    const names=match[2].split(';'), observedIndex=actual.header.indexOf(title)
    for(const row of rows) {
      const values=row[index].slice(1,-1).split(';')
      const got=actual.rows.get(Number(row[0]))?.[observedIndex]?.slice(1,-1).split(';')
      for(const [j,name] of names.entries()) {
        const value=Number(values[j])
        if (!Number.isFinite(value)) throw Error('Missing reference channel '+name)
        const channels=colors[name]??={}
        const m=channels[key]??={value,compared:0,differences:0}
        m.compared++
        if (m.value!==value || !got?.[j] || Number(got[j])!==value) m.differences++
      }
    }
  }
  return colors
}

function compareBooleanLiterals(reference,actual,rows) {
  const booleans={true:{value:true,compared:0,differences:0},false:{value:false,compared:0,differences:0}}
  const bar=reference.header.indexOf('bar_index')
  const field=reference.header.indexOf('b_sw'), observed=actual.header.indexOf('b_sw')
  for (const [i,row] of rows.entries()) {
    if (Number(row[bar])!==i || field<0) throw Error('Missing original v6 switch observation')
    const branch=i%7
    if (branch!==1 && branch!==2) continue
    const measurement=booleans[String(branch===1)]
    const expected=branch===1?'1':'0'
    measurement.compared++
    if (row[field]!==expected || actual.rows.get(Number(row[0]))?.[observed]!==expected) measurement.differences++
  }
  return booleans
}

async function compareOrderLiterals(page,version,bars,market,reference){
  const fields=version===5?{ascending:'sort_asc',descending:'sort_desc'}:
    {ascending:'sf_by_stamp',descending:'sf_by_index_desc'}
  const array=version===5?
    ['live = array.from(close, open, high, low, close[1])',
      'encode(ordering) => str.replace_all(str.tostring(array.sort_indices(live, ordering)), ", ", ";")']:
    ['type Lvl','    float price','    string name','    int stamp',
      'live = array.from(Lvl.new(close, "c", 3), Lvl.new(open, "o", 1), Lvl.new(high, "h", 2), Lvl.new(low, "l", 2), Lvl.new(close[1], "p", 0))',
      'encode(ordering, field) =>','    out = ""','    for i in live.sort_indices(ordering, sort_field=field)',
      '        out += live.get(i).name','    out']
  const source=['//@version='+version,'indicator("Explicit sort order")',...array,
    version===5?'a = encode(order.ascending)':'a = encode(order.ascending, 2)',
    version===5?'d = encode(order.descending)':'d = encode(order.descending, 1)',
    'log.info("ORDER|" + str.tostring(time, "#") + "|" + a + "|" + d)','plot(close)'].join('\n')
  const rows=new Map()
  const run=await executeChart(page,source,bars,market,false,[],[],[],'static',{},[],{logs:true})
  for(const text of pineMessages(run.logs,/^ORDER\|/)){
    const hit=/^ORDER\|(\d+)\|([^|]+)\|([^|]+)$/.exec(text)
    if(hit)rows.set(Number(hit[1]),{ascending:hit[2],descending:hit[3]})
  }
  const checks={}
  for(const [kind,field] of Object.entries(fields)){
    const col=reference.header.indexOf(field)
    const metric=checks[kind]={field,compared:0,differences:0}
    for(const bar of bars){
      const expected=reference.rows.get(bar.time)?.[col]
      const observed=rows.get(bar.time)?.[kind]
      metric.compared++
      if(expected!==undefined && observed===expected)continue
      metric.differences++
      metric.first??={time:bar.time,expected,actual:observed??null}
    }
  }
  return {script_sha256:createHash('sha256').update(source).digest('hex'),status:run.status,
    loggedBars:rows.size,distinct:[...rows.values()].filter(r=>r.ascending!==r.descending).length,checks}
}

async function checkDeclaredWindow(page,version,bars,market){
  const length=40
  const source='//@version='+version+'\nindicator("`calc_bars_count` demo", calc_bars_count = 40)\nplot(close, "Close", linewidth = 2)'
  const result=await executeChart(page,source,bars,market,false,['Close'])
  const expected=bars.slice(-length),observed=result.plots?.Close??[]
  return {rule:'https://www.tradingview.com/pine-script-docs/language/declaration-statements/#calc_bars_count',
    inputs:'native-capture OHLCV',captureContainsScriptOutputs:false,requested:length,
    source_sha256:createHash('sha256').update(source).digest('hex'),status:result.status,
    compared:expected.length,rendered:observed.length,first:observed[0]?.time,last:observed.at(-1)?.time,
    differences:expected.filter((bar,i)=>observed[i]?.time!==bar.time||observed[i]?.value!==bar.close).length}
}

function aggregate(bars, minutes) {
  const interval=minutes*60000, result=[]
  for (const bar of bars) {
    const time=Math.floor(bar.time/interval)*interval, last=result.at(-1)
    if (last?.time===time) {
      last.high=Math.max(last.high,bar.high);last.low=Math.min(last.low,bar.low)
      last.close=bar.close;last.volume+=bar.volume
    } else result.push({...bar,time,closeTime:time+interval})
  }
  return result
}

async function languageFeeds(directory, symbol, bars) {
  // These are exchange market inputs. The main chart still begins at bar 0
  // of its export. The 15m/60m contexts can see the preceding UTC hour.
  const fixture='testdata/pine-binance-btcusdt-oct19-warmup.csv'
  const csv=await readFile(path.join(replayInputs,path.basename(fixture)),'utf8')
  const input=csv.trim().split(/\r?\n/).slice(1).map(line=>{
    const [time,open,high,low,close,volume]=line.split(',').map(Number)
    return {time,open,high,low,close,volume,closeTime:time+60000}
  })
  const start=bars[0].time
  if (input.length!==120 || input.some((b,i)=>b.time!==start+(i-60)*60000)) throw Error('Unexpected BTCUSDT warm-up window')
  const priceFields=['open','high','low','close','volume']
  for (const [i,bar] of input.slice(60).entries()) {
    if (bar.time!==bars[i].time || priceFields.some(k=>bar[k]!==bars[i][k])) throw Error('Binance minute feed differs at '+bar.time)
  }
  // A separate five-minute chart export records its first bar and OHLCV.
  // Price history before this independently recorded start is unavailable
  // to the five-minute context, including on the first minute of this run.
  const fiveMinuteReference='v5/parity/harness_strategy_reentry.BTCUSDT.5.csv'
  const fiveText=await readFile(path.join(directory,fiveMinuteReference),'utf8')
  const five=parseLogs(messagesFromCSV(fiveText))
  const observed=[...five.rows.values()].slice(0,-1)
  const fiveBars=aggregate(bars,5), byTime=new Map(fiveBars.map(bar=>[bar.time,bar]))
  if (five.meta.tickerid!==symbol || five.meta.timeframe!=='5' || !observed.length ||
      Number(observed[0][five.header.indexOf('bar_index')])!==0 || Number(observed[0][0])!==start) {
    throw Error('Missing independent five-minute chart start')
  }
  for (const row of observed) {
    const bar=byTime.get(Number(row[0]))
    if(!bar || priceFields.some(k=>!sameValue(String(bar[k]),row[five.header.indexOf(k)]))) throw Error('Five-minute chart input differs at '+row[0])
  }
  const extended=input.slice(0,60).concat(bars)
  const feeds=[{symbol,timeframe:'5',bars:fiveBars},
    ...[15,60].map(tf=>({symbol,timeframe:String(tf),bars:aggregate(extended,tf)}))]
  const base='https://data.binance.vision/data/spot/daily/klines/BTCUSDT/1m/BTCUSDT-1m-'
  return {feeds,inputs:{fixture,fixture_sha256:createHash('sha256').update(csv.replaceAll('\r\n','\n')).digest('hex'),
    archives:[
      {url:base+'2026-10-18.zip',sha256:'7b4d9784e2034cb7a05860d2b67ceb74368eb5d71d8f2e16a04e00e2045cb784'},
      {url:base+'2026-10-19.zip',sha256:'b2fdee20be764f88cd640d933a492bcdfe833452fff1d6fb87b9ede081e8061b'}],
    minuteBarsBeforeChart:60,identicalOverlappingMinutes:60,
    fiveMinuteReference,fiveMinuteReference_sha256:createHash('sha256').update(fiveText.replaceAll('\r\n','\n')).digest('hex'),
    fiveMinuteOHLCVComparisons:observed.length,firstSecondaryOpen:Object.fromEntries(feeds.map(f=>[f.timeframe,f.bars[0].time]))}}
}

async function main() {
  const [directory,dist,output,matrixFixture] = process.argv.slice(2)
  if (!output) throw Error('Pass the conformance directory, preview build and report path.')
  const cases = ['v5/golden/harness_v5_gaps','v6/golden/harness_v6_language']
  const captures=[]
  await withPineBrowser(dist,async(page,hash)=>{
    let unusedArrayRead
    for (const script of cases) {
      const source=await readFile(path.join(directory,script+'.pine'),'utf8')
      const reference=script+'.BTCUSDT.1.log'
      const referenceText=await readFile(path.join(directory,reference),'utf8')
      const records=messagesFromCSV(referenceText)
      const ref=parseLogs(records), rows=[...ref.rows.values()]
      // The minute captures may end with a bar still forming at export time.
      rows.pop()
      if (!rows.length || rows.some(row=>row.length!==ref.header.length)) throw Error('Incomplete capture '+reference)
      const bars=rows.map(row=>{
        const [time,open,high,low,close,volume]=row.slice(0,6).map(Number)
        return {time,closeTime:time+60000,open,high,low,close,volume}
      })
      const symbol=ref.meta.tickerid||'BINANCE:BTCUSDT'
      const version=script.startsWith('v6/')?6:5
      const market={symbol,timeframe:'1',symbolInfo:{...ref.meta,ticker:'BTCUSDT',prefix:'BINANCE',tickerid:symbol,type:'crypto',
        currency:'USDT',basecurrency:'BTC',timezone:'Etc/UTC',session:'24x7',mintick:0.01,pointvalue:1,mincontract:0.00001}}
      const {feeds,inputs}=script.startsWith('v6/')?await languageFeeds(directory,symbol,bars):
        {feeds:[5,15,60].map(tf=>({symbol,timeframe:String(tf),bars:aggregate(bars,tf)}))}
      const run=await executeChart(page,source,bars,market,false,[],feeds,[],'static',{},[],{drawings:true,logs:true})
      const messages=pineMessages(run.logs,/^OPS(?:META|HEAD|LAST)?\|/)
      const actual=parseLogs(messages)
      const checks={}
      for (const [i,name] of ref.header.entries()) {
        const field={compared:0,differences:0}
        checks[name]=field
        for (const row of rows) {
          field.compared++
          const got=actual.rows.get(Number(row[0]))?.[actual.header.indexOf(name)]
          if (sameValue(got,row[i])) continue
          field.differences++
          field.first??={time:Number(row[0]),expected:row[i],actual:got??null}
        }
      }
      const drawingXLoc={}
      if(version===5){
        drawingXLoc.bar_index=compareDrawing(run,'lines',['x1','x2'],['set_xloc_x1','set_xloc_x2'],'bar_index',ref,bars)
      }else{
        const columns=['bx_left','bx_right'], keys=['left','right']
        // The original v6 source mutates the same box on every bar, alternating
        // the coordinate type. Replay the preceding prefix to inspect both states.
        drawingXLoc.bar_time=compareDrawing(run,'boxes',keys,columns,'bar_time',ref,bars)
        const prefix=bars.slice(0,-1)
        const preceding=await executeChart(page,source,prefix,market,false,[],feeds,[],'static',{},[],{drawings:true})
        drawingXLoc.bar_index=compareDrawing(preceding,'boxes',keys,columns,'bar_index',ref,prefix)
      }
      const palette=await checkPalette(page,version,bars,market)
      const sortOrder=await compareOrderLiterals(page,version,bars,market,ref)
      const declarationWindow=await checkDeclaredWindow(page,version,bars,market)
      if(version===5)unusedArrayRead=await compareUnusedArrayRead(page,directory,bars,market)
      captures.push({script:script+'.pine',reference,status:run.status,message:run.message,bars:bars.length,
        source_sha256:createHash('sha256').update(source.replaceAll('\r\n','\n')).digest('hex'),
        reference_sha256:createHash('sha256').update(referenceText.replaceAll('\r\n','\n')).digest('hex'),
        loggedBars:actual.rows.size,headerExact:ref.header.join(',')===actual.header.join(','),
        ...(inputs&&{secondaryInputs:inputs,booleans:compareBooleanLiterals(ref,actual,rows)}),
        colors:compareColors(ref,actual,rows),palette,sortOrder,declarationWindow,drawingXLoc,checks})
    }
    const checks=captures.flatMap(c=>Object.values(c.checks))
    const matrixDefaults=await compareMatrixDefaults(page,matrixFixture??path.resolve(directory,'../../PineTS-'+matrixRevision,matrixReferencePath))
    const nativeNumeric=await replayNativeNumeric(page)
    const report={runtime_sha256:hash,source:'https://github.com/be-thomas/OpenPineScript/tree/a796015632c9b1120fe55f285616adbb924f754e/conformance',
      comparisons:checks.reduce((a,c)=>a+c.compared,0),differences:checks.reduce((a,c)=>a+c.differences,0),captures,matrixDefaults,unusedArrayRead,nativeNumeric}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(captures.map(c=>({script:c.script,status:c.status,logged:c.loggedBars,message:c.message})),report.differences)
    console.log('Matrix defaults',matrixDefaults.status,matrixDefaults.comparisons,
      Object.values(matrixDefaults.checks).reduce((n,c)=>n+c.differences,0))
    const [unusedRead,usedRead]=unusedArrayRead.executions
    console.log('Array read',unusedRead.status,unusedRead.compared,usedRead.status,usedRead.compared,usedRead.triggered.status)
    console.log('Native numeric',nativeNumeric.comparisons,nativeNumeric.differences)
    const numericIncomplete=[nativeNumeric.monthly,nativeNumeric.limits].some(proof=>
      proof.captures.some(run=>run.status!=='model'||!run.plotsExact)||proof.diagnostics.some(run=>!run.matched))
    if(matrixDefaults.status!=='model' || matrixDefaults.comparisons!==28 || Object.values(matrixDefaults.checks).some(c=>c.differences) ||
      unusedArrayRead.bars!==16 || unusedRead.compared!==16 || usedRead.compared!==10 ||
      unusedArrayRead.executions.some(c=>c.status!=='model'||c.differences) ||
      usedRead.triggered.status!=='diagnostic' || !usedRead.triggered.prepared || usedRead.triggered.rendered ||
      !/Index 5 is out of bounds, array size is 3/.test(usedRead.triggered.message??'') ||
      report.differences || nativeNumeric.differences || numericIncomplete || captures.some(c=>c.status!=='model' || !c.headerExact || c.loggedBars!==c.bars ||
      c.declarationWindow.status!=='model' || c.declarationWindow.rendered!==40 || c.declarationWindow.differences ||
      Object.values(c.drawingXLoc).some(d=>!d.matched) ||
      [c.palette,c.sortOrder].some(p=>p.status!=='model' || Object.values(p.checks).some(m=>m.compared!==c.bars || m.differences))))process.exitCode=1
  })
}

function compareDrawing(run,kind,keys,columns,xloc,reference,bars){
  const time=bars.at(-1).time, row=reference.rows.get(time)
  const expected=columns.map(name=>Number(row[reference.header.indexOf(name)]))
  const objects=run.drawings?.[kind], object=objects?.[0]
  const actual=keys.map(key=>object?.[key]??null)
  return {columns,status:run.status,bars:bars.length,time,expected,actual,xloc:object?.xloc??null,
    matched:run.status==='model' && objects?.length===1 && object.xloc===xloc && expected.every((n,i)=>Number.isFinite(n) && n===actual[i])}
}
main().catch(error=>{console.error(error);process.exitCode=1})
