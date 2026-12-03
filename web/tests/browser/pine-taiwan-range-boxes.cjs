// node --experimental-strip-types web/tests/browser/pine-taiwan-range-boxes.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, sha, verified, siteMarkets} = require('./pine-taiwan-market.cjs')
const {parseChartExport, executeChart, withPineBrowser} = require('./pine-test-browser.cjs')
const {compare} = require('./pine-taiwan-signed-volume.cjs')
const {sameBar, byTime} = require('./pine-taiwan-financial-precision.cjs')

const fixture = 'pine-tv-taiwan-range-boxes-20261129.json'
const changeFixture = {
  file:'pine-tv-taiwan-change-history-20261129.json',
  sha256:'ce9bbf1efa148b5eb7f9e4d4b8e56a60cf798dd98f2321916f44413d6bb7f40c',
}
const changeBaseline = {
  file:'pine-site-taiwan-change-history-20261129-before.json.gz',
  sha256:'a8193951627130f6ee275ba70065252642be8eecfedc24dffd276174065ae040',
}
const baseline = {
  file:'pine-site-taiwan-range-boxes-20261129-before.json.gz',
  sha256:'b6c1f3a9ac304d82281380bb4875afad536752b7b8c1dfbf6d7d1d7f110cd41d',
}
const peer = 'TWSE_DLY:2317'
const key = (symbol, timeframe) => symbol + '/' + timeframe

async function nativeRows(ref, titles) {
  const csv = gunzipSync(await verified({file:ref.file, sha256:ref.packed_sha256}))
  assert.equal(sha(csv), ref.csv_sha256)
  const parsed = parseChartExport(csv, titles, {includeVolume:false, allowExtra:true, studyBlock:true})
  assert.equal(parsed.length, ref.exported)
  const at = suffix => titles.findIndex(t => t.endsWith(' '+suffix) && t.length===suffix.length+3)
  const index = at('index'), start = at('time'), end = at('end'), shares = at('shares')
  const rows = parsed.filter(r => r.values[index] !== null)
  assert.ok(parsed.slice(0, parsed.length-rows.length).every(r => r.values.every(v => v===null)))
  for (const [i, {bar,values}] of rows.entries()) {
    assert.equal(values[index], i)
    assert.equal(values[start], bar.time)
    assert.ok(values[end]>bar.time && Number.isFinite(values[shares]))
    Object.assign(bar, {closeTime:values[end], volume:values[shares], forming:values[end]>Date.parse(ref.downloaded_at)})
  }
  assert.deepEqual([rows.length, rows[0].bar.time, rows.at(-1).bar.time], [ref.activeRows, ref.first, ref.last])
  return rows
}

function compareInputs(ref, rows, titles, market, weeks) {
  const chart = market.bars.slice(-rows.length)
  const reasons = rows.map(({bar},i) => {
    const site=chart[i]
    if (!site || site.time!==bar.time) return 'different-bar-index'
    if (bar.forming || site.forming) return 'forming-bar'
    return sameBar(bar,site) ? null : 'different-candle'
  })
  if (ref.source==='peer') {
    for (const [i,{values}] of rows.entries()) {
      if (reasons[i]) continue
      const [start,end,high,low,close] = ['start','end','high','low','close'].map(k => values[titles.indexOf('PX peer '+k)])
      const bar=weeks.get(start)
      if (!bar || bar.forming || [end,high,low,close].some(v => v===null) ||
          end!==bar.closeTime || high!==bar.high || low!==bar.low || close!==bar.close)
        reasons[i]='different-or-unavailable-peer-week'
    }
  }
  // The copied range depends on the preceding four bars as well as the
  // current group. The peer's update counter retains the entire history.
  const eligible=[], excluded=[], currentInputs=[]
  for (const [i,row] of rows.entries()) {
    if (!reasons[i]) currentInputs.push(row)
    const first=ref.source==='peer' ? 0 : ref.source==='range' ? Math.max(0,Math.floor(i/4)*4-4) : i
    const missing=reasons.slice(first,i+1).find(Boolean)
    if (missing) excluded.push({time:row.bar.time, reason:reasons[i]??'different-dependent-history', input:missing})
    else eligible.push(row)
  }
  return {eligible, excluded, currentInputs}
}

// The peer rectangle replaces all four coordinates on every valid bar.
// Its copy and cumulative update counter have a longer dependency history.
function peerGeometry(run, titles, rows) {
  if (run.status!=='model') return {status:run.status,message:run.message}
  const results=compare(run,titles,rows)
  const fields=['PX peer start','PX peer end','PX peer high','PX peer low','PX peer close','PX left','PX right','PX top','PX bottom']
  return {sameInput:rows.map(r=>r.bar.time), columns:Object.fromEntries(fields.map(f=>[f,results.columns[f]]))}
}

async function main() {
  const [preview, output] = process.argv.slice(2)
  assert.ok(preview && output)
  const raw = await input(fixture), spec = JSON.parse(raw)
  const change = JSON.parse(await verified(changeFixture))
  assert.deepEqual(change.market, spec.market)
  assert.deepEqual(change.marketFixture, spec.marketFixture)
  const base = JSON.parse(await verified(spec.marketFixture))
  const calendar = JSON.parse(await verified(base.calendar)), minutes = base.minuteSources['2330']
  const intra = JSON.parse(gunzipSync(await verified(minutes.endpoint)))
  assert.equal(intra.input_sha256, sha(await verified(minutes.inputs)))
  const requests = new Map([[key(peer,'1W'),{symbol:peer,timeframe:'1W'}]])
  for (const {symbol,timeframe} of spec.captures) requests.set(key(symbol,timeframe),{symbol,timeframe})
  const feeds=await siteMarkets(spec,spec.market,null,[...requests.values()],{calendar,minutes:{2330:intra.minutes},allowForming:true})
  const markets=new Map(feeds.map(m=>[key(m.symbol,m.timeframe),m])), weeks=byTime(markets.get(key(peer,'1W')).bars)
  const sources={}
  for (const [name,ref] of Object.entries(spec.sources)) sources[name]=(await verified(ref)).toString('utf8')
  sources.change = (await verified(change.source)).toString('utf8')
  const previous=JSON.parse(gunzipSync(await verified(baseline)))
  assert.equal(previous.fixture_sha256,sha(raw))
  const oldChange=JSON.parse(gunzipSync(await verified(changeBaseline)))
  assert.equal(oldChange.runtime_sha256,previous.runtime_sha256)
  assert.deepEqual(oldChange.changeHistory.fixture,changeFixture)
  const report={fixture, fixture_sha256:sha(raw), market:spec.market, baseline, cases:[], diagnostics:[],
    changeHistory:{fixture:changeFixture, before:changeBaseline, cases:[]}}
  await withPineBrowser(preview, async(page, hash) => {
    report.runtime_sha256=hash
    for (const ref of [...spec.captures, ...change.captures]) {
      const control = ref.source === 'change'
      const titles = control ? change.titles : spec.titles[ref.source]
      const rows = await nativeRows(ref,titles)
      const m=markets.get(key(ref.symbol,ref.timeframe))
      const {eligible,excluded,currentInputs}=compareInputs(ref,rows,titles,m,weeks)
      const run=await executeChart(page,sources[ref.source],m.bars,m,false,titles,feeds,[],'static',{},[],
        {seriesTitles:true,drawings:true,fullDiagnostic:true,plotRange:[ref.first,ref.last]})
      const results = control ? report.changeHistory.cases : report.cases
      results.push({id:ref.id,source:ref.source,symbol:ref.symbol,timeframe:ref.timeframe,
        csv_sha256:ref.csv_sha256,first:ref.first,last:ref.last,sameInput:eligible.map(r=>r.bar.time),excluded,
        all:compare(run,titles,rows),aligned:compare(run,titles,eligible),
        ...(run.drawings && {boxes:run.drawings.boxes.map(({xloc,left,right,top,bottom})=>({xloc,left,right,top,bottom}))}),
        ...(ref.source==='peer' && {peerGeometry:peerGeometry(run,titles,currentInputs)})})
    }
    for (const ref of spec.diagnostics) {
      const m=markets.get(key(ref.symbol,ref.timeframe))
      const run=await executeChart(page,sources[ref.source],m.bars,m,false,[],feeds,[],'static',{},[],{fullDiagnostic:true})
      report.diagnostics.push({...ref,site:{status:run.status,message:run.message??null}})
    }
  })
  await writeFile(output,JSON.stringify(report)+'\n')
  for (const c of report.cases) console.log(c.id,c.sameInput.length,c.aligned.status,c.aligned.differences??c.aligned.message)
  for (const d of report.diagnostics) console.log(d.source,d.site.status,d.site.message)
  for (const c of [...report.cases, ...report.changeHistory.cases]) {
    assert.equal(c.aligned.status,'model',c.id)
    assert.equal(c.aligned.differences,0,c.id)
    if (c.peerGeometry) assert.ok(Object.values(c.peerGeometry.columns).every(s=>s.differences===0),c.id)
  }
  for (const [i,c] of report.changeHistory.cases.entries()) {
    const before=oldChange.changeHistory.cases[i]
    assert.equal(before.csv_sha256,c.csv_sha256)
    assert.deepEqual(before.sameInput,c.sameInput)
    assert.ok(before.aligned.differences>0,c.id)
  }
  const weekly = report.cases.find(c => c.id === 'peer-2330-1W')
  assert.equal(weekly.all.differences, 0, weekly.id)
  for (const [i,d] of report.diagnostics.entries()) {
    assert.equal(previous.diagnostics[i].site.status,'model',d.source)
    assert.deepEqual(d.site,{status:'diagnostic',message:d.code+' · '+d.message+'（第 '+d.stack[0].line+' 行）'})
  }
}

main().catch(err=>{console.error(err);process.exitCode=1})
