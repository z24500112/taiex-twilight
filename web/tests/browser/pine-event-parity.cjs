// Usage: node tests/browser/pine-event-parity.cjs <Pine Logs.csv or authorized plot export.json> <site datasets.json> <preview dist> <report.json>
const { readFile, writeFile } = require('node:fs/promises')
const { createHash } = require('node:crypto')
const path = require('node:path')
const { withPineBrowser, executeChart, replayInputs } = require('./pine-test-browser.cjs')

const requests = [['dividends','gross'],['earnings','actual'],['splits','numerator']]
const titles = requests.flatMap(([kind]) =>
  ['on','off'].flatMap(look => ['on','off'].map(gaps => kind+'_'+gaps+'_'+look)))
const barKeys=['time','closeTime','open','high','low','close','volume']
const chartPlots=['chart_time','chart_close_time','chart_open','chart_high','chart_low','chart_close','chart_volume','chart_history','chart_confirmed']
const sha = content => createHash('sha256').update(content).digest('hex')
function number(value) {
  if (value==='NaN' || value==='na') return null
  if (!value || !Number.isFinite(Number(value))) throw Error('Invalid number in Pine Logs: '+value)
  return Number(value)
}

function parseLogs(csv) {
  const messages = csv.trim().split(/\r?\n/).map(line => line.slice(line.indexOf(',')+1).replace(/^"|"$/g,''))
  const metas = new Set(messages.filter(msg=>msg.startsWith('EVENTMETA|')))
  if (metas.size!==1) throw Error('Expected one chart identity from the original company event probe.')
  const [,symbol,timeframe,timezone,currency,session,tick] = [...metas][0].split('|')
  if (!symbol?.includes(':') || !timeframe || !timezone || !currency || !session || !(number(tick)>0))
    throw Error('Incomplete chart metadata')
  const rows = messages.filter(msg=>msg.startsWith('EVENTROW|')).map(line => {
    const fields = line.split('|').slice(1).map(number)
    if(fields.length!==7+titles.length) throw Error('Unexpected company event probe or incomplete log record')
    const [time,closeTime,open,high,low,close,volume,...values] = fields
    if(!Number.isSafeInteger(time) || !Number.isSafeInteger(closeTime) || closeTime<=time || [open,high,low,close].some(v=>v===null))
      throw Error('Missing OHLC values or bar window')
    return {bar:{time,closeTime,open,high,low,close,volume},values}
  })
  if (!rows.length) throw Error('No historical chart rows in capture')
  rows.sort((a,b)=>a.bar.time-b.bar.time)
  if(rows.some((r,i)=>i>0 && rows[i-1].bar.closeTime>r.bar.time)) throw Error('Duplicate or overlapping historical bars')
  const [prefix,ticker] = symbol.split(':')
  return {rows,format:'pine-logs-csv',market:{symbol,timeframe,session,symbolInfo:{tickerid:symbol,prefix,ticker,timezone,currency,chartSession:session,mintick:number(tick)}}}
}

function parsePlotRows(doc,local) {
  const {market,plots,rows,timeUnit}=doc
  if (!market || !/^[^:\s]+:[^:\s]+$/.test(market.symbol) ||
      !['timeframe','timezone','currency','session'].every(k=>typeof market[k]==='string'&&market[k].trim()) ||
      !Number.isFinite(market.mintick) || market.mintick<=0 || !['ms','s'].includes(timeUnit)) {
    throw Error('Missing plot-export market identity or timestamp unit')
  }
  for(const k of ['symbol','timeframe','timezone','currency','session','mintick']) {
    if(local[k]!==market[k])throw Error('Site and reference market metadata differ: '+k)
  }
  if(!Array.isArray(plots)||!Array.isArray(rows)||!rows.length)throw Error('Plot metadata and rows are required')
  const byTitle=new Map(),ids=new Set()
  for(const plot of plots){
    if(typeof plot?.id!=='string'||!plot.id||typeof plot.title!=='string'||!plot.title||
       ids.has(plot.id)||byTitle.has(plot.title))throw Error('Invalid or duplicate plot ID/title')
    ids.add(plot.id);byTitle.set(plot.title,plot.id)
  }
  for(const title of [...chartPlots,...titles])if(!byTitle.has(title))throw Error('Missing reference plot: '+title)
  const historical=[]
  let excluded=0,previousTime=-Infinity
  for(const row of rows){
    const time=timeUnit==='s'?row.time*1000:row.time
    if(!Number.isSafeInteger(row.time)||!Number.isSafeInteger(time)||time<=previousTime)throw Error('Invalid or unordered plot timestamp')
    previousTime=time
    function value(title) {
      const id=byTitle.get(title)
      if(!row.plots || !Object.hasOwn(row.plots,id))throw Error('Missing plot value for '+title+' at '+time)
      const n=row.plots[id]
      if(n!==null&&!Number.isFinite(n))throw Error('Expected numeric or null plot '+title+' at '+time)
      return n
    }
    const [openTime,closeTime,open,high,low,close,volume,history,confirmed]=chartPlots.map(value)
    const values=titles.map(value)
    if(time!==openTime)throw Error('Chart open time differs from the row timestamp at '+time)
    if(![0,1].includes(history)||![0,1].includes(confirmed))throw Error('Missing historical or confirmed state')
    if(!history || !confirmed){
      excluded++
      continue
    }
    if(excluded || !Number.isSafeInteger(closeTime)||closeTime<=time||
        ![open,high,low,close].every(Number.isFinite) ||
        high<Math.max(open,low,close)||low>Math.min(open,high,close) ||
        (volume!==null && volume<0) || historical.at(-1)?.bar.closeTime>time)throw Error('Invalid historical bar at '+time)
    historical.push({bar:{time,closeTime,open,high,low,close,volume},values})
  }
  if(!historical.length)throw Error('No confirmed historical bars')
  const [prefix,ticker]=market.symbol.split(':')
  return {rows:historical,excluded,format:'plot-rows-json',market:{symbol:market.symbol,timeframe:market.timeframe,
    session:market.session,symbolInfo:{tickerid:market.symbol,prefix,ticker,timezone:market.timezone,currency:market.currency,
      chartSession:market.session,mintick:market.mintick}}}
}

function parseCapture(text,local) {
  const json=text.trimStart().startsWith('{')
  const parsed=json?parsePlotRows(JSON.parse(text.trimStart()),local):parseLogs(text)
  if(local.symbol!==parsed.market.symbol)throw Error('Local event datasets must name the exact symbol of the capture')
  if(local.bars===undefined && !json)return parsed
  if(!Array.isArray(local.bars))throw Error('Plot exports require independent site OHLCV bars')
  if(local.bars.some((b,i)=>!Number.isSafeInteger(b?.time)||(i>0 && b.time<=local.bars[i-1].time)))throw Error('Invalid or unordered site timestamps')
  const from=parsed.rows[0].bar.time,to=parsed.rows.at(-1).bar.time
  const site=local.bars.filter(b=>b.time>=from&&b.time<=to)
  if(site.length!==parsed.rows.length)throw Error('Site and reference have different historical bar counts in the comparison window')
  parsed.rows.forEach((r,i)=>{
    for(const key of barKeys){
      if(!Object.hasOwn(site[i],key)||r.bar[key]!==site[i][key])throw Error('Site bar differs at '+r.bar.time+' for '+key)
    }
    r.bar=Object.fromEntries(barKeys.map(k=>[k,site[i][k]]))
  })
  return {...parsed,siteBarsChecked:site.length}
}

async function main() {
  const [captureFile,inputFile,dist,reportFile] = process.argv.slice(2)
  if (!reportFile) throw Error('Pass the log CSV or authorized plot JSON, site inputs JSON, preview directory and report path.')
  const sourceFile = path.join(replayInputs,'pine-tv-corporate-events.pine')
  const [capture,inputs,source] = await Promise.all([captureFile,inputFile,sourceFile].map(p=>readFile(p,'utf8')))
  const local = JSON.parse(inputs)
  const {rows,market,format,excluded,siteBarsChecked}=parseCapture(capture,local)
  const events = requests.map(([kind,field]) => {
    const dataset = local.series?.[kind+'.'+field]
    if (!dataset?.dataset || !dataset.unit || !Array.isArray(dataset.items) ||
       dataset.items.some(p=>!Number.isSafeInteger(p.time) || !Number.isFinite(p.value))) throw Error('Missing or invalid site data for '+kind+'.'+field)
    return {kind,field,ticker:local.symbol,dataset}
  })
  await withPineBrowser(dist,async (page,runtime_sha256) => {
    const run = await executeChart(page,source,rows.map(r=>r.bar),market,false,[...titles,...chartPlots],[],events)
    if(run.status==='model'){
      for(const [i,key] of barKeys.entries()){
        const points=run.plots?.[chartPlots[i]]
        if(points?.length!==rows.length || rows.some(({bar},j)=>points[j]?.time!==bar.time||points[j].value!==bar[key])){
          throw Error('Local worker chart input differs from the capture: '+key)
        }
      }
    }
    const series = {}
    const noReference = []
    let differences = 0
    for(const [i,title] of titles.entries()){
      const points = run.plots?.[title]??[]
      const result = {compared:0,expectedValues:0,differences:0,expectedFirstValid:null,actualFirstValid:null}
      series[title] = result
      for(const [j,row] of rows.entries()){
        const expected=row.values[i], actual=points[j]
        if(expected!==null){ result.expectedValues++; result.expectedFirstValid??=j }
        if(Number.isFinite(actual?.value)) result.actualFirstValid??=j
        result.compared++
        if(actual?.time===row.bar.time && (expected===null?actual.value===null:
          Number.isFinite(actual.value) && Math.abs(expected-actual.value)<=1e-9+1e-8*Math.abs(expected))) continue
        differences++;result.differences++
        result.first??={bar:j,time:row.bar.time,expected,actual:actual?.value??null,actualTime:actual?.time??null}
      }
      if(!result.expectedValues) noReference.push(title)
    }
    const report = {symbol:market.symbol,timeframe:market.timeframe,bars:rows.length,runtime_sha256,source_sha256:sha(source),
      capture_sha256:sha(capture),captureFormat:format,excludedNonHistoricalBars:excluded??0,
      siteBarsChecked:siteBarsChecked??0,site_data_sha256:sha(inputs),sources:events.map(e=>[e.kind,e.field,e.dataset.dataset]),execution:run.status,
      ...(run.message&&{message:run.message}),absoluteTolerance:1e-9,relativeTolerance:1e-8,comparisons:rows.length*titles.length,
      differences,seriesWithoutReferenceValue:noReference,series}
    await writeFile(reportFile,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({bars:rows.length,execution:run.status,differences,seriesWithoutReferenceValue:noReference}))
    if(run.status!=='model'||differences||noReference.length)process.exitCode=1
  })
}
module.exports={parseCapture}
if(require.main===module)main().catch(error=>{console.error(error.message);process.exitCode=1})
