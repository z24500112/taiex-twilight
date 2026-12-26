// Run source as text in the preview build's isolated browser worker.
const { chromium } = require('playwright')
const assert = require('node:assert/strict')
const { createServer } = require('node:http')
const { readFile } = require('node:fs/promises')
const { appendFileSync, existsSync } = require('node:fs')
const { createHash } = require('node:crypto')
const path = require('node:path')

// PINE_ENGINE=rust: the build's Rust engine (pine-rust-worker.js, pine-engine.wasm)
// runs the scripts, in the place of the JavaScript one and against the same
// recordings; what it says it cannot run goes to the JavaScript engine, as on the
// stock page, and is counted, a live chart of what it does not go on with too;
// PINE_ENGINE_LOG names a file for the counts of many
// replays (scripts/pine-replay-all.mjs).
const rust = process.env.PINE_ENGINE === 'rust'

async function withPineBrowser(dist, run) {
  const runtime = await readFile(path.join(dist, 'pine-runtime.js'))
  const [rustWorker, module] = rust ? await Promise.all(['pine-rust-worker.js', 'pine-engine.wasm'].map(f => readFile(path.join(dist, f)))) : []
  const frame = await readFile(path.join(dist, 'pine-sandbox.html'))
  const server = createServer((req, res) => {
    if (req.url === '/pine-sandbox.html') {
      res.setHeader('Content-Type', 'text/html'); res.end(frame)
    } else if (req.url === '/pine-runtime.js') {
      res.setHeader('Content-Type', 'application/javascript'); res.end(runtime)
    } else if (rust && req.url === '/pine-rust-worker.js') {
      res.setHeader('Content-Type', 'application/javascript'); res.end(rustWorker)
    } else if (rust && req.url === '/pine-engine.wasm') {
      res.setHeader('Content-Type', 'application/wasm'); res.end(module)
    } else if (req.url === '/') {
      res.setHeader('Content-Type', 'text/html')
      res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self'; frame-src 'self'; object-src 'none'")
      res.end('<!doctype html><title>Pine execution tests</title>')
    } else { res.writeHead(404); res.end() }
  })
  const listen = () => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  await listen()
  const browserPath = [process.env.PINE_BROWSER_PATH, chromium.executablePath(),
    'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p => p && existsSync(p))
  let browser
  try {
    browser = await chromium.launch({headless:true, ...(browserPath && {executablePath:browserPath})})
    let page
    for (let attempt=0; ; attempt++) {
      page = await browser.newPage()
      try {
        await page.goto('http://127.0.0.1:' + server.address().port)
        break
      } catch (error) {
        // Windows can allocate a port reserved by Chromium, such as 6566.
        if (attempt >= 3 || !String(error).includes('net::ERR_UNSAFE_PORT')) throw error
        await page.close()
        await new Promise(resolve => server.close(resolve))
        await listen()
      }
    }
    await page.evaluate(async () => { window.pineWorkerSource = await (await fetch('/pine-runtime.js')).blob() })
    if (rust) await page.evaluate(async () => {
      const [source, module] = await Promise.all(['/pine-rust-worker.js', '/pine-engine.wasm'].map(async f => (await fetch(f)).blob()))
      window.pineRust = {source, module, runs:0, refused:{}}
    })
    await run(page, createHash('sha256').update(runtime).digest('hex'))
    if (rust) {
      const {runs, refused} = await page.evaluate(() => window.pineRust)
      process.stderr.write('PINE_ENGINE=rust ' + JSON.stringify({runs, refused}) + '\n')
      if (process.env.PINE_ENGINE_LOG) appendFileSync(process.env.PINE_ENGINE_LOG, JSON.stringify({script:path.basename(process.argv[1]), args:process.argv.slice(2).map(a => path.basename(a)), runs, refused}) + '\n')
    }
  } finally {
    if (browser) await browser.close()
    await new Promise(resolve => server.close(resolve))
  }
}

function parseChartExport(raw, titles, {allowExtra=false, includeVolume=true, studyBlock=false}={}) {
  const columns = ['time','open','high','low','close',...(includeVolume ? ['Volume'] : [])]
  const [header, ...lines] = raw.toString('utf8').trimEnd().split(/\r?\n/)
  const expected=[...columns,...titles], names=header.split(',')
  if(!allowExtra)assert.deepEqual(names,expected)
  let positions
  if(studyBlock){
    // Other studies may export identical metadata titles. Locate this study by
    // its complete ordered column list, preserving every other CSV field.
    assert.ok(allowExtra && titles.length)
    assert.deepEqual(names.slice(0,columns.length),columns)
    const starts=names.flatMap((_,i)=>i>=columns.length && titles.every((name,j)=>names[i+j]===name)?[i]:[])
    assert.equal(starts.length,1,'Expected one matching study in the original export')
    positions=[...columns.keys(),...titles.map((_,i)=>starts[0]+i)]
  }else{
    positions=expected.map((name,i)=>allowExtra?names.indexOf(name):i)
    if(allowExtra)assert.ok(positions.every((i,n)=>i>=0&&i===names.lastIndexOf(expected[n])))
  }
  let previous = 0
  return lines.map(line => {
    const rawCells = line.split(',')
    assert.equal(rawCells.length,names.length)
    const cells=positions.map(i=>rawCells[i])
    const [stamp, open, high, low, close, volume] = cells.slice(0, columns.length).map(Number)
    const time = stamp * 1000
    assert.ok(Number.isSafeInteger(time) && time > previous && cells.slice(0, columns.length).every(Boolean))
    assert.ok([open, high, low, close].every(Number.isFinite) && (!includeVolume || Number.isFinite(volume)))
    previous = time
    const values = cells.slice(columns.length).map(cell => {
      const value = cell === '' ? null : Number(cell)
      assert.ok(value === null || Number.isFinite(value))
      return value
    })
    return {bar:{time, open, high, low, close, ...(includeVolume && {volume})}, values}
  })
}

function compareChartSeries(points, rows, column, equal, mismatches) {
  const check = {compared:0,differences:0,missing:0,firstValid:null,lastValid:null,maxError:0}
  for (const [i, row] of rows.entries()) {
    const point = points?.[i]
    const value = row.values[column], time = row.bar.time
    check.compared++
    if (value === null) check.missing++
    else {
      check.firstValid ??= time
      check.lastValid = time
      if (Number.isFinite(point?.value)) check.maxError = Math.max(check.maxError, Math.abs(point.value - value))
    }
    if (point?.time === time && equal(point.value, value)) continue
    check.differences++
    const difference={time,expected:value,actual:point?.value??null,present:point!==undefined}
    check.first ??= difference
    mismatches?.push(difference)
  }
  return check
}

// The worker executes the original Pine source with the saved delivery clock.
// Explicit date arguments, timers and performance.now() remain native.
const replayClock = `{
  let observedAt;
  addEventListener('message', ({data}) => {
    if (Number.isSafeInteger(data.replayAt)) observedAt = data.replayAt;
  });
  const NativeDate = Date;
  self.Date = new Proxy(NativeDate, {
    construct(target, args, receiver) {
      return Reflect.construct(target, args.length || observedAt === undefined ? args : [observedAt], receiver);
    },
    apply(target, receiver, args) {
      return observedAt === undefined ? Reflect.apply(target, receiver, args) : new NativeDate(observedAt).toString();
    },
    get(target, key, receiver) {
      return key === 'now' ? () => observedAt ?? NativeDate.now() : Reflect.get(target, key, receiver);
    },
  });
}\n`

function executeChart(page, source, bars, market, trades = false, plotTitles = [], feeds = [], events = [], mode = 'static', props = {}, updates = [],
  {drawings: captureDrawings = false, polylines: capturePolylines = false, tables: captureTables = false, series: captureSeries = false, rendering: captureRendering = false, colors: captureColors = false, inputs: captureInputs = false, reads: captureReads = false,
    seriesTitles: captureSeriesTitles = false, plotStyles = false, priceLevels = false, frames: captureFrames = false, drawingFrames: captureDrawingFrames = false, logs: captureLogs = false, fullDiagnostic = false,
    queuedUpdates = false, replayStartAt, requestLimit, libraries = [], calendars = {}, initialInputs, inputUpdates = [], hostData = false, plotRange, alerts: captureAlerts = false, timeout: timeoutMs = 30_000} = {}) {
  assert.ok(!inputUpdates.length || mode === 'static' && !trades, 'Input updates require a static indicator replay')
  if (replayStartAt !== undefined) {
    assert.ok(!queuedUpdates && Number.isSafeInteger(replayStartAt) && updates.every(update=>Number.isSafeInteger(update.replayAt)),
      'Clocked replays need a delivery time on each sequential frame')
  }
  const clockPrelude=replayStartAt===undefined?undefined:replayClock
  const execute = engine => page.evaluate(({engine, source, bars, market, trades, plotTitles, feeds, events, mode, props, updates, captureDrawings,capturePolylines,
    captureTables,captureSeries,captureSeriesTitles,plotStyles,priceLevels,captureRendering,captureColors,captureInputs,captureReads,captureFrames,captureDrawingFrames,captureLogs,fullDiagnostic,queuedUpdates,replayStartAt,clockPrelude,requestLimit,libraries,calendars,initialInputs,inputUpdates,hostData,plotRange,captureAlerts,timeoutMs}) => new Promise(resolve => {
    const rustEngine = engine === 'rust' ? window.pineRust : undefined
    if (rustEngine) rustEngine.runs++
    const iframe = document.createElement('iframe')
    iframe.sandbox = 'allow-scripts'
    iframe.src = '/pine-sandbox.html'
    const channel = new MessageChannel()
    let prepared = false, rendered = false, warnings = 0, missing = false, settled = false, alertsDrained = false
    const plots = {}
    const reads = [], frames = [], drawingFrames = [], logs = [], logFrames = [], inputFrames = [], alerts = []
    const captureInputFrames = inputUpdates.length > 0
    let model, firstLog = 0, firstRead = 0
    const expectedLiveModels=updates.length+1
    let liveModels=0
    let drawings, polylines, tables, series, seriesTitles, rendering, colors, inputs, styles, levels
    const send = msg => channel.port1.postMessage(msg)
    // The site's delayed TWSE ticker serves the same stored company and
    // candles. Prefer an exact fixture if both ticker IDs were captured.
    const storedTicker = ticker => typeof ticker==='string' && /^TWSE_DLY:(?:[0-9]{4}|00[0-9]{2,4}[A-Z]?)$/.test(ticker)
      ? ticker.replace(/^TWSE_DLY:/,'TWSE:') : undefined
    const finish = (status, message='', fills) => {
      if (settled) return
      settled = true; clearTimeout(timeout)
      send({kind:'dispose'})
      channel.port1.close(); iframe.remove()
      resolve({prepared, rendered, warnings, status, ...(message && {message:fullDiagnostic?message:message.slice(0,240)}),
        ...(fills && {fills}), ...(plotTitles.length && {plots}), ...(drawings && {drawings}), ...(capturePolylines && {polylines}),
        ...(tables && {tables}), ...(series && {series}), ...(seriesTitles && {seriesTitles}), ...(rendering && {rendering}), ...(colors && {colors}), ...(inputs && {inputs}), ...(captureReads && {reads}), ...(captureFrames && {frames}),
        ...(captureDrawingFrames && {drawingFrames}), ...(plotStyles && {styles}), ...(priceLevels && {levels}),
        ...(captureLogs && {logs,logFrames}), ...(captureInputFrames && {inputFrames}), ...(captureAlerts && {alerts})})
    }
    const finishModel = () => {
      // The worker posts a bar's alerts after the model of its execution.
      if (captureAlerts && !settled && !alertsDrained) { alertsDrained = true; setTimeout(finishModel, 1000); return }
      if (missing || !trades) finish(missing?'fixture-data':'model')
      else send({kind:'context',id:2,select:['strategy','trades']})
    }
    const timeout = setTimeout(() => finish('timeout'), timeoutMs)
    // The other engine takes the script over (src/pine-engine.ts).
    const refuse = why => {
      rustEngine.refused[why] = (rustEngine.refused[why] ?? 0) + 1
      settled = true; clearTimeout(timeout); send({kind:'dispose'}); channel.port1.close(); iframe.remove()
      resolve('refused')
    }
    // The Rust engine hears of the bars from the last one it has.
    let known = bars.at(-1)?.time
    const update = ({bars:next,reason='update',replayAt}) => {
      send({kind:'bars',...(rustEngine ? {tail:true,bars:next.filter(bar=>bar.time>=known)} : {bars:next}),reason,replayAt})
      known = next.at(-1)?.time
    }
    // The next of a live chart's updates, once what came before is shown.
    const advance = () => {
      if(queuedUpdates){
        liveModels++
        if(liveModels===1)updates.forEach(update)
        if(liveModels===expectedLiveModels)finishModel()
        return
      }
      const next=updates.shift()
      if(next){feeds=next.feeds??feeds;update(next)}
      else finishModel()
    }
    channel.port1.onmessage = ({data:m}) => {
      const said = m.kind === 'error' ? m.message : m.kind === 'reply' ? m.error : undefined
      if (rustEngine && !settled && typeof said === 'string' && said.startsWith('not supported yet: ')) {
        refuse(said.slice(19).replace(/ at \d+:\d+$/, ''))
        return
      }
      if (m.kind === 'connected' && rustEngine) send({kind:'module',bytes:rustEngine.module})
      if (m.kind === 'connected') send({kind:'prepare',source,id:1,instanceId:'corpus'})
      else if (m.kind === 'reply' && m.id === 1) {
        if (m.error) return finish(missing?'fixture-data':'diagnostic',m.error)
        prepared = true
        if (captureInputs) inputs = m.value.inputs
        send({kind:'execute',source,instanceId:'corpus',replayAt:replayStartAt,request:{mode,bars,market,props,requestLimit,inputs:initialInputs}})
      } else if (m.kind === 'read') {
        if(captureReads)reads.push([m.resource,...m.args.slice(0,m.resource==='library'?3:2)])
        if(hostData && (m.resource==='bars'||m.resource==='symbol')) {
          window.readPineSiteData(m.resource,m.args).then(value=>send({kind:'data',id:m.id,...value}),error=>{
            missing=true
            send({kind:'data',id:m.id,error:error.message})
          })
          return
        }
        if(m.resource==='calendar' && calendars[m.args[0]]){
          send({kind:'data',id:m.id,value:calendars[m.args[0]]});return
        }
        if(m.resource==='library'){
          const [author,name,version]=m.args
          const library=libraries.find(item=>item.author===author&&item.name===name&&item.version===version)
          if(library){send({kind:'data',id:m.id,value:library.source});return}
        }
        if(m.resource==='footprints'){
          const [symbol,tf,range]=m.args
          const feed=feeds.find(f=>f.symbol===symbol && f.timeframe===tf && (f.footprintsByTicks||Array.isArray(f.footprints)))
          if(feed?.footprintsByTicks){
            const rows=feed.footprintsByTicks[range?.ticksPerRow]
            if(!Array.isArray(rows))throw Error('Unexpected footprint row width: '+range?.ticksPerRow)
            send({kind:'data',id:m.id,value:rows});return
          }
          if(feed){send({kind:'data',id:m.id,value:feed.footprints});return}
        }
        // Pine Seeds come from their own resource, answered like events.
        if (m.resource === 'seed') {
          const [from,symbol] = m.args
          const found = events.find(e=>e.kind==='seed' && e.ticker===from && e.field===symbol)
          if (found) {
            if(found.error)send({kind:'data',id:m.id,error:found.error.message,status:found.error.status})
            else send({kind:'data',id:m.id,value:found.dataset})
            return
          }
        }
        if (m.resource === 'events') {
          const [kind,ticker,field,period] = m.args
          const matches = (e,symbol) => e.kind===kind && e.ticker===symbol && e.field===field && e.period===period
          const alias=storedTicker(ticker)
          const found = events.find(e=>matches(e,ticker)) ?? (alias && events.find(e=>matches(e,alias)))
          if (found) {
            if(found.error)send({kind:'data',id:m.id,error:found.error.message,status:found.error.status})
            else send({kind:'data',id:m.id,value:found.dataset})
            return
          }
        }
        if (m.resource === 'symbol' && m.args[0] === market.symbol && feeds.length) {
          send({kind:'data',id:m.id,value:market.symbolInfo})
          return
        }
        if(m.resource==='symbol'){
          const info=feeds.find(feed=>feed.symbol===m.args[0]&&feed.symbolInfo)?.symbolInfo
          if(info){send({kind:'data',id:m.id,value:info});return}
          const alias=storedTicker(m.args[0])
          const stored=alias && feeds.find(feed=>feed.symbol===alias&&feed.symbolInfo)?.symbolInfo
          if(stored){send({kind:'data',id:m.id,value:{...stored,tickerid:m.args[0],prefix:'TWSE_DLY'}});return}
        }
        if(m.resource==='symbol' && m.args[0].split(';')[0]===market.symbol && feeds.some(feed=>feed.symbol===m.args[0])){
          send({kind:'data',id:m.id,value:{...market.symbolInfo,tickerid:m.args[0]}})
          return
        }
        if (m.resource === 'bars') {
          const [ticker,tf,range] = m.args
          const alias=storedTicker(ticker)
          const feed = feeds.find(f => f.symbol===ticker && f.timeframe===tf) ??
            (alias && feeds.find(f=>f.symbol===alias && f.timeframe===tf))
          if (feed) {
            if (feed.error) {
              send({kind:'data',id:m.id,error:feed.error.message,status:feed.error.status})
              return
            }
            const values = feed.bars.filter(b => (range?.from==null || b.time>=range.from) && (range?.to==null || b.time<=range.to))
            send({kind:'data',id:m.id,value:range?.limit==null?values:values.slice(-range.limit)})
            return
          }
        }
        missing = true
        send({kind:'data',id:m.id,error:'測試行情未提供此外部資源 ('+[m.resource,...(m.args??[]).slice(0,2).map(String)].join(' ')+')'})
      } else if (m.kind === 'logs') {
        if(captureLogs)for(const entry of m.value)logs.push(entry)
      } else if (m.kind === 'model') {
        rendered = true
        if (captureInputs && m.value.inputs.some(i=>i.pineActiveId !== undefined)) inputs = m.value.inputs
        if(captureInputFrames)model=m.value
        if(captureLogs)logFrames.push(logs.length)
        if (captureDrawings) drawings = {lines:m.value.lines,boxes:m.value.boxes,linefills:m.value.linefills??[]}
        if (capturePolylines) polylines = m.value.polylines ?? []
        if (captureTables) tables = m.value.tables??[]
        // The colors the chart paints: each plot's default color, plotcandle and
        // plotbar colors by bar, bgcolor ranges and barcolor bars.
        if (captureColors) colors = {styles:Object.fromEntries(m.value.series.map(s=>[s.title,s.style?.color??null])),
          candles:Object.fromEntries(m.value.series.filter(s=>Array.isArray(s.bars)).map(s=>[s.title,
            s.bars.flatMap((b,i)=>b?[{time:b.time,color:s.barColors?.[i]?.color??null}]:[])])),
          backgrounds:(m.value.backgrounds??[]).map(({from,to,color})=>({from,to,color})), barColors:m.value.barColors??[]}
        if (captureRendering) rendering = {labels:m.value.labels??[], fills:m.value.fills, anchorTime:m.value.anchorTime,
          ids:Object.fromEntries(m.value.series.map(s=>[s.title,s.id])),
          styles:Object.fromEntries(m.value.series.map(s=>[s.title,{color:s.style?.color,display:s.display}]))}
        if (captureSeries) series = m.value.series.map(s=>s.points)
        if (captureSeriesTitles) seriesTitles = m.value.series.map(s=>s.title)
        if (plotStyles) styles=m.value.series.map(s=>({title:s.title,kind:s.kind,style:s.style}))
        if (priceLevels) levels=(m.value.priceLines??[]).map(({title,price,color,width,lineStyle})=>({title,price,color,width,lineStyle}))
        if (captureFrames) frames.push(m.value.series.map(s=>s.points))
        if (captureDrawingFrames) drawingFrames.push({drawings:{lines:m.value.lines},rendering:{labels:m.value.labels}})
        // Export only the observed time range to the test process. The worker
        // and its model still receive and calculate the complete input history.
        for (const s of m.value.series) if (plotTitles.includes(s.title)) plots[s.title] = plotRange
          ? s.points.filter(p=>p.time>=plotRange[0]&&p.time<=plotRange[1]) : s.points
        // plotcandle and plotbar: "<title>.open" and so on read that price of each bar.
        for (const title of plotTitles) {
          const field=/^(.*)\.(open|high|low|close)$/.exec(title)
          const candles=field&&m.value.series.find(s=>s.title===field[1]&&Array.isArray(s.bars))
          if(!candles)continue
          const points=candles.bars.flatMap(b=>b?[{time:b.time,value:Number.isFinite(b[field[2]])?b[field[2]]:null}]:[])
          plots[title]=plotRange?points.filter(p=>p.time>=plotRange[0]&&p.time<=plotRange[1]):points
        }
        if(mode==='live'&&!rustEngine)advance()
      }
      else if (m.kind === 'warning') warnings++
      // What the chart's alerts log lists: alert() and alertcondition() on live bars.
      else if (m.kind === 'alert') { if (captureAlerts) alerts.push(m.value) }
      else if (m.kind === 'done') {
        // The legacy worker acknowledges each delivered snapshot with "done".
        // For a live replay the final model, after all updates, owns completion.
        if(mode==='live' && rendered){
          if(!rustEngine || settled)return
          if(updates.length && !m.goesOn)refuse('what does not go on')
          else advance()
          return
        }
        if(captureInputFrames && model){
          inputFrames.push({values:model.inputValues,
            ...(captureInputs && {enabled:model.inputs.map(input=>input.pineActive !== false)}),
            plots:Object.fromEntries(model.series.filter(s=>plotTitles.includes(s.title)).map(s=>[s.title,s.points])),
            logs:logs.slice(firstLog), reads:reads.slice(firstRead)})
          model=undefined
          firstLog=logs.length; firstRead=reads.length
          const next=inputUpdates.shift()
          if(next){send({kind:'update',inputs:next});return}
        }
        if (rendered) finishModel()
        else finish(missing?'fixture-data':'no-model')
      } else if (m.kind === 'reply' && m.id === 2) {
        if (!Array.isArray(m.value?.trades) && !(m.value?.strategy && m.value.trades==null))
          finish('diagnostic',m.error || 'Missing trade ledger')
        else finish('model','',m.value.trades??[])
      } else if (m.kind === 'fatal' || m.kind === 'error') finish(missing?'fixture-data':'diagnostic',m.message)
    }
    const workerSource=rustEngine?.source ?? window.pineWorkerSource
    const worker=clockPrelude?new Blob([clockPrelude,workerSource],{type:'application/javascript'}):workerSource
    iframe.onload = () => iframe.contentWindow.postMessage(worker, '*', [channel.port2])
    document.body.append(iframe)
  }),{engine,source,bars,market,trades,plotTitles,feeds,events,mode,props,updates,captureDrawings,capturePolylines,captureTables,captureSeries,captureSeriesTitles,plotStyles,priceLevels,captureRendering,captureColors,captureInputs,captureReads,captureFrames,captureDrawingFrames,captureLogs,fullDiagnostic,queuedUpdates,replayStartAt,clockPrelude,requestLimit,libraries,calendars,initialInputs,inputUpdates,hostData,plotRange,captureAlerts,timeoutMs})
  if (!rust) return execute('js')
  return execute('rust').then(result => result === 'refused' ? execute('js') : result)
}

// Replays can run from the workspace or the downloadable client source.
const packagedInputs=path.resolve(__dirname,'../../testdata')
const replayInputs=existsSync(packagedInputs)?packagedInputs:path.resolve(__dirname,'../../../testdata')
module.exports = {withPineBrowser, executeChart, parseChartExport, compareChartSeries, replayInputs}
