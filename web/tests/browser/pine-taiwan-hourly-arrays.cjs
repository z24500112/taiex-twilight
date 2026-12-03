const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync, gzipSync} = require('node:zlib')
const {expect} = require('playwright/test')
const {input, sha, verified} = require('./pine-taiwan-market.cjs')
const {storeBars, frames} = require('./pine-taiwan-adjusted-weeks.cjs')
const {pineMessages} = require('./pine-logs.cjs')

async function captureHourlyArrays(browser, base, cookies, renderedBuild, periodRecords=false) {
  const family = periodRecords?'period-records':'hourly-arrays', stem='pine-tv-taiwan-'+family+'-20261203'
  const prefix = periodRecords?'DU':'HA', logPattern=new RegExp('^'+prefix+'M?6\\|')
  const fixture = stem+'.json', raw = await input(fixture)
  const spec = JSON.parse(raw), source = String(await verified(spec.source)).replaceAll('\r\n','\n').trimEnd()
  assert.equal(sha(source),spec.source.editorSha256)
  await verified(spec.siteInputs)
  const {createPineFeed} = await import('../../src/pine-feed.ts')
  const output = {fixture, fixture_sha256:sha(raw), inputs:spec.siteInputs, editorSha256:sha(source),
    verificationStart:spec.verificationStart, through:spec.through, markets:{}, prices:{}, cases:{}}
  const context = await browser.newContext({viewport:{width:1440,height:900}})
  await context.addCookies(cookies)
  const feed = createPineFeed(spec.through,async route=>{
    const response = await context.request.get(base+'/api/v1'+route)
    assert.ok(response.ok(),route+' HTTP '+response.status())
    return response.json()
  })
  try {
    for (const symbol of new Set(spec.captures.map(c=>c.symbol))) {
      const code = symbol.split(':')[1], page = await context.newPage()
      const errors = []
      let messages = []
      page.on('pageerror',err=>errors.push(err.message))
      page.on('console',entry=>{
        const text = entry.text()
        if (text.includes(prefix+'6|') || text.includes(prefix+'M6|')) messages.push({text})
      })
      output.markets[symbol] = await feed.lookupSymbolInfo(symbol)
      await page.goto(base+'/?symbol='+code+'&mode=daily&date_mode=fixed&date='+spec.through)
      const open = page.getByRole('button',{name:'進階分析',exact:true})
      assert.equal(await open.evaluate(el=>el.nextElementSibling?.textContent),'加入自選')
      await open.click()
      const panel = page.getByRole('dialog',{name:'進階分析'}), error = panel.getByRole('alert')
      await panel.getByText('分析截止 '+spec.through,{exact:true}).waitFor()
      await panel.getByRole('combobox',{name:'Pine 主圖代號'}).selectOption(symbol)
      const editor = panel.getByRole('textbox',{name:'Pine Script 原始碼'})
      await editor.fill(source)
      await panel.getByRole('button',{name:'套用到圖表',exact:true}).click()
      for (const {frame,peer} of spec.captures.filter(c=>c.symbol===symbol && !c.repeat)) {
        const id = symbol+'/'+frame, header = prefix+'M6|'+symbol+'|'+frame+'|'
        if (frame!=='1D') {
          messages = []
          await panel.getByRole('button',{name:frames[frame],exact:true}).click()
        }
        const bars = storeBars(await feed.loadRange({symbol,timeframe:frame},{}))
        output.prices[id] = bars
        const read = ()=>pineMessages(messages,logPattern)
        await expect.poll(async()=>{
          if (await error.count()) throw Error(id+' '+await error.innerText())
          return read().some(line=>line.startsWith(header))
        },{timeout:90000,message:id+' native-source calculation'}).toBe(true)
        const all = read(), end = all.findLastIndex(s=>s.startsWith(header))
        const start = all.slice(0,end).findLastIndex(s=>s.startsWith(prefix+'M6|'))+1
        const logs = all.slice(start,end+1)
        assert.deepEqual(logs.at(-1).split('|').slice(3,6),[spec.timezone,spec.session,peer],id)
        const seen = logs.slice(0,-1).map(s=>{
          const [tag,ticker,tf,bar] = s.split('|')
          assert.deepEqual([tag,ticker,tf],[prefix+'6',symbol,frame],id)
          return Number(bar.split(',')[0])
        })
        const times = new Set(bars.map(b=>b[0]))
        assert.ok(seen.every((t,i)=>times.has(t) && (!i || t>seen[i-1])),id+' logged bar times')
        assert.equal(await editor.inputValue(),source)
        output.cases[id] = logs
        console.log(id,seen.length,'rows')
      }
      const build = await renderedBuild(page)
      if (output.build) assert.deepEqual(output.build,build)
      output.build = build
      assert.deepEqual(errors,[])
      await page.close()
    }
  } finally {feed.destroy(); await context.close()}
  const bytes = Buffer.from(JSON.stringify(output)), target = process.env.PINE_HOURLY_ARRAYS_RECEIPT
  if (target) await writeFile(target,gzipSync(bytes,{level:9}))
  else assert.equal(sha(bytes),sha(gunzipSync(await input('pine-site-taiwan-'+family+'-20261203-workspace.json.gz'))))
}

module.exports = {captureHourlyArrays}
