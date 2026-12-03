// node web/tests/pine-drawing-limits.mjs <conformance directory> <preview directory> <report.json>
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFile, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {Worker} from 'node:worker_threads'

const [directory, dist, output] = process.argv.slice(2)
if (!output) throw Error('Pass the conformance directory, preview build and report path.')
const base = 'v5/parity/probe_drawing_limits', interval = 5 * 60_000
const [source, csv, runtime] = await Promise.all([
  readFile(join(directory, base + '.pine'), 'utf8'),
  readFile(join(directory, base + '.BTCUSDT.5.csv'), 'utf8'),
  readFile(join(dist, 'pine-runtime.js')),
])
const hash = data => createHash('sha256').update(data).digest('hex')
const sourceHash = hash(source.replaceAll('\r\n','\n')), csvHash = hash(csv.replaceAll('\r\n','\n'))
assert.equal(sourceHash, '510817cc65c7249f11912f5e905800dbf5a29070e9c56f089dfa738ec818eca3')
assert.equal(csvHash, 'bfa7024bd4c3bb6289ba70fe807064043cfb5c0561c58055f4e73eeb1c040ea0')
const reference = csv.trim().split(/\r?\n/).slice(1).map(line => {
  const comma = line.indexOf(',')
  return {time:Date.parse(line.slice(0,comma)), message:line.slice(comma+1).replace(/^"|"$/g,'')}
})
const start = reference[0].time, tick = reference.at(-1).time
const bars = Array.from({length:1 + Math.floor((tick-start)/interval)}, (_,i) => ({
  time:start+i*interval, closeTime:start+(i+1)*interval,
  open:100, high:101, low:99, close:100, volume:1,
}))
bars.at(-1).forming = true
const market = {symbol:'BINANCE:BTCUSDT', timeframe:'5', symbolInfo:{
  ticker:'BTCUSDT', tickerid:'BINANCE:BTCUSDT', prefix:'BINANCE', timezone:'Etc/UTC', session:'24x7',
  type:'crypto', currency:'USDT', basecurrency:'BTC', mintick:0.01,
}}

// The preview worker sends logs and the corresponding model on the same port.
async function run(program, candles, logs, replayTick=false) {
  const worker = new Worker(`const {parentPort}=require('node:worker_threads');global.self=global;
  self.postMessage=m=>parentPort.postMessage(m);
  parentPort.on('message',data=>self.onmessage({data}));\n` + runtime.toString('utf8'), {eval:true})
  let timer
  try {
    return await new Promise((resolve,reject) => {
      timer = setTimeout(() => reject(Error('Drawing probe timed out')),30_000)
      worker.once('error',reject)
      worker.once('exit',code => reject(Error('Worker exited before emitting a model ('+code+')')))
      worker.on('message',m => {
        if (m.kind==='logs') {
          for(const {text} of m.value){
            const parsed = /^\[([^\]]+)\]\s+((?:HIST|LF|LOOP|AFTER)\|.*)$/.exec(text)
            if (parsed) logs.push({time:Date.parse(parsed[1]),message:parsed[2]})
          }
        } else if (m.kind==='model') {
          if(replayTick){
            replayTick=false
            worker.postMessage({kind:'bars',bars:candles,reason:'update'})
          }else resolve(m.value)
        }
        else if (m.kind==='error' || m.kind==='fatal') reject(Error(m.message))
        else if (m.kind==='read') reject(Error('Unexpected external read: '+m.resource))
      })
      worker.postMessage({kind:'execute',source:program,instanceId:'drawing-limits',request:{mode:'live',market,bars:candles}})
    })
  } finally {
    clearTimeout(timer)
    await worker.terminate()
  }
}
const logs = []
let model, error, explicitDelete = false
try {
  // The original AFTER message was emitted on a market update. Attach with
  // the active candle first, then send the synthetic quote as a live update.
  model = await run(source,bars,logs,true)
  // Independent regression: delete the eleventh of fifteen live IDs twice,
  // then create two more. Only the six oldest remaining IDs are collected.
  const deletionModel = await run(`//@version=5
indicator("Explicit deletion before collection", max_lines_count=10, max_labels_count=10)
for k = 0 to 14
    line.new(k, close, k + 1, close)
    label.new(k, close, str.tostring(k))
ln = array.get(line.all, 10)
lbl = array.get(label.all, 10)
line.delete(ln)
label.delete(lbl)
line.delete(ln)
label.delete(lbl)
for k = 15 to 16
    line.new(k, close, k + 1, close)
    label.new(k, close, str.tostring(k))`,[bars[0]],[])
  const surviving = [6,7,8,9,11,12,13,14,15,16]
  explicitDelete = deletionModel.lines.length===10 && deletionModel.labels.length===10 &&
    surviving.every((value,i)=>deletionModel.lines[i].x1===value && deletionModel.labels[i].text===String(value))
} catch (reason) {
  error = String(reason)
}
const checks = Object.fromEntries(['HIST','LF','LOOP','AFTER'].map(key=>[key,{compared:0,differences:0}]))
const details = []
for (const [i, ref] of reference.entries()) {
  const [kind, ...payload] = ref.message.split('|')
  const actual = logs[i]
  const [name, ...observed] = (actual?.message || '').split('|')
  const expectedCounts = kind==='HIST' ? payload.slice(1) : kind==='LOOP' ? payload[0].split(',') : payload
  const actualCounts = kind==='HIST' ? observed.slice(1) : kind==='LOOP' ? (observed[0]||'').split(',') : observed
  // The final TV realtime message is stamped at tick arrival. PineTS dates
  // logs at bar open. Both must identify the same five-minute bar.
  const ordered = name===kind && actual.time===Math.floor(ref.time/interval)*interval &&
    (kind!=='HIST' || payload[0]===observed[0]) && expectedCounts.length===actualCounts.length
  for (const [j,value] of expectedCounts.entries()) {
    checks[kind].compared++
    if (!ordered || value!==actualCounts[j]) {
      checks[kind].differences++
      details.push({log:i,kind,time:ref.time,position:j,expected:value,actual:actualCounts[j]??null})
    }
  }
}
// The reference only logged counts. Separately verify that GC leaves the
// latest drawn objects in the same model that displays the script.
const lineStarts = model?.lines.map(line => line.x1) ?? []
const labelTexts = model?.labels.map(label => label.text) ?? []
const oldestFirst = lineStarts.length===12 && labelTexts.length===12 &&
  lineStarts.every((value,i)=>value===18+i) && labelTexts.every((value,i)=>value===String(19+i))
const differences = details.length
const report = {
  completed:!!model && !error, passed:!!model && !error && !differences && oldestFirst && explicitDelete && logs.length===reference.length,
  runtime_sha256:hash(runtime),
  source:'https://github.com/be-thomas/OpenPineScript/tree/a796015632c9b1120fe55f285616adbb924f754e/conformance',
  script:base+'.pine', script_sha256:sourceHash, reference:base+'.BTCUSDT.5.csv', reference_sha256:csvHash,
  reference_log_count:reference.length, worker_log_count:logs.length,
  compared_counts:Object.values(checks).reduce((total,group)=>total+group.compared,0),
  differences, checks, details, model_survivors:{oldest_first:oldestFirst,line_starts:lineStarts,label_texts:labelTexts},
  synthetic_delete_regression:{passed:explicitDelete},
  same_ohlcv_verified:false, inputs:{bar_count:bars.length, first_bar_open:start, forming_bar_open:bars.at(-1).time,
    reference_realtime_log_time:tick, ohlcv:'Synthetic OHLCV. The numeric counts depend only on creation order and bar state.'},
  scope:'Pine v5 with declared limits of 10 for lines and labels. LF checks two na line IDs; no non-empty fill quota is measured. The fixed public corpus has no independent original capture for 500. Other limits, drawing types and versions remain unverified.',
  ...(error && {error}),
}
await writeFile(output, JSON.stringify(report,null,2)+'\n')
console.log(report.passed ? 'PASS' : 'FAIL', report.worker_log_count+' logs,', report.compared_counts+' comparisons,', differences+' differences')
if (!report.passed) process.exitCode = 1
