const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile} = require('node:fs/promises')
const path = require('node:path')
const {gunzipSync} = require('node:zlib')
const {replayInputs} = require('./pine-test-browser.cjs')

const input = file => readFile(path.join(replayInputs,file))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
async function verified(ref) {
  const raw = await input(ref.file)
  assert.equal(sha(raw),ref.sha256,ref.file)
  return raw
}

// Exercise the same feed as the stock page using the saved site responses.
async function openSiteFeed(spec, ref, warmup, extra = {}) {
  const snapshot = JSON.parse(gunzipSync(await verified(ref)))
  const {createPineFeed} = await import('../../src/pine-feed.ts')
  assert.equal(snapshot.through,spec.through)
  const stocks = new Map(snapshot.instruments.map(s=>[s.symbol,s]))
  if (warmup) {
    const chart = stocks.get(warmup.chart.split(':').at(-1))
    assert.ok(warmup.warmup.at(-1).date < chart.bars[0].date)
    chart.bars = [...warmup.warmup,...chart.bars]
  }
  return createPineFeed(spec.through, async requestPath => {
    const {pathname,searchParams:q} = new URL(requestPath,'http://localhost')
    const [,resource,raw] = pathname.split('/')
    if (pathname === '/realtime/quotes') return {items:[]}
    if (pathname === '/pine-calendar') {
      const from=q.get('from'), to=q.get('to'), calendar=extra.calendar??snapshot.calendar
      assert.ok(from && to && calendar?.[0]?.date<=from && calendar.at(-1).date>=to,requestPath)
      return {items:calendar.filter(day=>day.date>=from && day.date<=to)}
    }
    if (pathname.startsWith('/pine-tape/') && extra.tape) {
      const ticker=decodeURIComponent(pathname.slice('/pine-tape/'.length))
      assert.equal(q.get('group'),'dates')
      assert.ok(q.get('to')<=extra.tape.through)
      assert.ok(extra.tape.result.some(r=>r.records===0 && ticker==='TWSE:'+r.symbol),requestPath)
      return {items:[]}
    }
    if (pathname.startsWith('/realtime/candles/') && extra.minutes) {
      const rows=extra.minutes[pathname.split('/').at(-1)]?.[q.get('interval')]
      assert.ok(rows && q.get('date')===spec.through && q.get('include_closing_auction')==='false',requestPath)
      return {items:rows}
    }
    const stock = stocks.get(decodeURIComponent(raw).split(':').at(-1))
    assert.ok(stock,requestPath)
    const {bars,adjustments,...listing} = stock
    if (resource==='instruments') {
      assert.equal(q.get('date'),spec.through)
      return listing
    }
    assert.equal(q.get('end'),spec.through)
    if (resource==='prices') {
      assert.equal(q.get('volume_basis'),'twse_non_block')
      return {items:bars}
    }
    assert.equal(resource,'pine-adjustments')
    assert.equal(q.get('mode'),'default')
    if(extra.adjustments?.[requestPath]) {
      const captured=extra.adjustments[requestPath]
      assert.ok(q.get('from')>=snapshot.from)
      assert.equal(adjustments?.status,200)
      assert.deepEqual(captured.items,adjustments.response.items.filter(item=>item.date>q.get('from')))
      return captured
    }
    assert.equal(q.get('from'),snapshot.from)
    assert.equal(adjustments?.status,200)
    return adjustments.response
  })
}

async function siteMarkets(spec, ref, warmup, requests = spec.symbols.map(symbol=>({symbol,timeframe:spec.timeframe})), extra = {}) {
  const feed = await openSiteFeed(spec,ref,warmup,extra)
  try {
    return await Promise.all(requests.map(async ({symbol,timeframe})=>{
      const config = {symbol,timeframe,session:spec.session}
      const bars = await feed.loadRange(config,{})
      assert.ok(bars.length>0 && bars.every((b,i)=>!b.forming || (extra.allowForming && i===bars.length-1)))
      return {...config,bars,symbolInfo:await feed.lookupSymbolInfo(symbol)}
    }))
  } finally {feed.destroy()}
}

module.exports = {input,sha,verified,openSiteFeed,siteMarkets}
