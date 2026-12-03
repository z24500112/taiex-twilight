const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync, gzipSync} = require('node:zlib')
const {expect} = require('playwright/test')
const {input, sha, verified} = require('./pine-taiwan-market.cjs')
const {storeBars, frames} = require('./pine-taiwan-adjusted-weeks.cjs')
const {pineMessages} = require('./pine-logs.cjs')
const {parseChartExport} = require('./pine-test-browser.cjs')

const programs = {
  halts: {pattern: /^TWH(P|L|META|LAST)\|/, meta: 'TWHMETA', row: 'TWHP'},
  warmup: {pattern: /^TWM(6|META6)\|/, meta: 'TWMMETA6', row: 'TWM6'},
  strategy: {pattern: /^TWTS(META)?\|/, meta: 'TWTSMETA', row: 'TWTS'},
}
const hostTime = line => Number(line.split('|')[1].split(',')[0])

async function fieldSelectorReadout(context,base,renderedBuild,build) {
  const fixture='pine-tv-taiwan-field-selectors-20261127.json'
  const raw=await input(fixture), spec=JSON.parse(raw), ref=spec.captures.find(c=>c.version===6)
  const source=String(await verified({file:ref.program,sha256:ref.source_sha256}))
  const native=gunzipSync(await verified({file:ref.file,sha256:ref.packed_sha256}))
  assert.equal(sha(native),ref.csv_sha256)
  const last=parseChartExport(native,ref.columns,{includeVolume:false}).at(-1)
  const fields=ref.columns.flatMap((label,i)=>label==='Plot'?[]:[[label,last.values[i]]])
  const page=await context.newPage()
  try {
    await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+spec.cutoff)
    await page.getByRole('button',{name:'進階分析',exact:true}).click()
    const panel=page.getByRole('dialog',{name:'進階分析'})
    await panel.getByText('分析截止 '+spec.cutoff,{exact:true}).waitFor()
    await panel.getByRole('combobox',{name:'Pine 主圖代號'}).selectOption(spec.symbol)
    const editor=panel.getByRole('textbox',{name:'Pine Script 原始碼'})
    await editor.fill(source)
    await panel.getByRole('button',{name:'套用到圖表',exact:true}).click()
    await panel.getByRole('button',{name:'移除 Taiwan stock field selectors v6',exact:true}).waitFor()
    await panel.getByRole('button',{name:'資料視窗',exact:true}).click()
    const window=panel.getByRole('region',{name:'資料視窗',exact:true})
    await window.getByText(fields.at(-1)[0],{exact:true}).waitFor()
    const labels=fields.map(([label])=>label)
    const displayed=await window.locator('.vela-dw-row').evaluateAll((rows,names)=>rows.flatMap(row=>{
      const label=row.querySelector('.vela-dw-label').textContent
      return names.includes(label)?[[label,Number(row.querySelector('.vela-dw-value').textContent.replaceAll(',',''))]]:[]
    }),labels)
    assert.deepEqual(displayed,fields)
    assert.equal(await editor.inputValue(),source)
    assert.deepEqual(await renderedBuild(page),build)
    return {fixture,fixture_sha256:sha(raw),program:ref.program,source_sha256:sha(source),csv_sha256:sha(native),
      analysisDate:spec.cutoff,symbol:spec.symbol,timeframe:spec.timeframe,time:last.bar.time,fields:displayed}
  } finally {await page.close()}
}

async function captureCrossMarket(browser, base, cookies, renderedBuild) {
  const fixture = 'pine-tv-taiwan-cross-market-fills-20261203.json'
  const raw = await input(fixture), spec = JSON.parse(raw)
  const output = {fixture, fixture_sha256: sha(raw), inputs: spec.siteInputs,
    verificationStart: spec.verificationStart, through: spec.through, markets: {}, prices: {}, cases: {}}
  const {createPineFeed} = await import('../../src/pine-feed.ts')
  const context = await browser.newContext({viewport: {width: 1440, height: 900}})
  await context.addCookies(cookies)
  const feed = createPineFeed(spec.through, async route => {
    const response = await context.request.get(base + '/api/v1' + route)
    assert.ok(response.ok(), route + ' HTTP ' + response.status())
    return response.json()
  })
  try {
    const framesBySymbol = {
      'TWSE_DLY:2330': Object.keys(frames), 'TWSE_DLY:3321': Object.keys(frames),
      'TWSE_DLY:00662': ['1D','1W','1M','60'], 'TPEX:6488': ['1M'],
    }
    for (const [symbol, timeframes] of Object.entries(framesBySymbol)) {
      output.markets[symbol] = await feed.lookupSymbolInfo(symbol)
      for (const timeframe of timeframes) {
        output.prices[symbol + '/' + timeframe] = storeBars(await feed.loadRange({symbol, timeframe}, {}))
      }
    }
    for (const code of ['2330','3321']) for (const [key, program] of Object.entries(programs)) {
      const symbol = 'TWSE_DLY:' + code, ref = spec.sources[key]
      const source = String(await verified(ref)), page = await context.newPage()
      const errors = []
      let messages = []
      page.on('pageerror', e => errors.push(e.message))
      page.on('console', msg => {const text = msg.text(); if (text.includes('TW')) messages.push({text})})
      await page.goto(base + '/?symbol=' + code + '&mode=daily&date_mode=fixed&date=' + spec.through)
      const open = page.getByRole('button', {name: '進階分析', exact: true})
      assert.equal(await open.evaluate(el => el.nextElementSibling?.textContent), '加入自選')
      await open.click()
      const panel = page.getByRole('dialog', {name: '進階分析'}), error = panel.getByRole('alert')
      const editor = panel.getByRole('textbox', {name: 'Pine Script 原始碼'})
      await panel.getByText('分析截止 ' + spec.through, {exact: true}).waitFor()
      await panel.getByRole('combobox', {name: 'Pine 主圖代號'}).selectOption(symbol)
      await editor.fill(source)
      await panel.getByRole('button', {name: '套用到圖表', exact: true}).click()
      const chartFrames = spec.captures.filter(c => c.symbol === symbol && !c.repeat).map(c => c.frame)
      for (const timeframe of chartFrames) {
        if (timeframe !== '1D') {
          messages = []
          await panel.getByRole('button', {name: frames[timeframe], exact: true}).click()
        }
        const id = symbol + '/' + timeframe, header = program.meta + '|' + symbol + '|' + timeframe + '|'
        const read = () => pineMessages(messages, program.pattern)
        await expect.poll(async () => {
          if (await error.count()) throw Error(id + ' ' + key + ': ' + await error.innerText())
          return read().some(line => line.startsWith(header))
        }, {timeout: 90000, message: id + ' ' + key + ' completed calculation'}).toBe(true)
        // On a market reload the worker may emit two runs. A final metadata
        // record belongs to exactly one execution and carries its ticker/frame.
        const all = read(), end = all.findLastIndex(line => line.startsWith(header))
        const start = all.slice(0,end).findLastIndex(line => line.startsWith(program.meta+'|')) + 1
        const logs = all.slice(start,end+1).filter(line => !line.startsWith('TWHLAST|'))
        const bars = logs.filter(line => line.startsWith(program.row+'|')).map(hostTime)
        const hostBars = new Set(output.prices[id].map(bar => bar[0]))
        assert.ok(bars.every((t,i) => hostBars.has(t) && (!i || t > bars[i-1])), id+' '+key+' timestamps')
        assert.equal(await editor.inputValue(), source)
        const shot = {logs}
        if (key === 'strategy') {
          const ledger = panel.getByRole('region', {name: ref.title+'交易明細'})
          await ledger.locator('h3 small').waitFor()
          shot.trades = await ledger.locator('tbody tr').evaluateAll(rows => rows.map(tr => [...tr.cells].map(td => td.textContent)))
          assert.equal(Number((await ledger.locator('h3 small').innerText()).match(/\d+/)[0]),shot.trades.length)
          assert.ok(shot.trades.every(row => row.length === 12))
        }
        const chart = output.cases[id] ??= {}
        chart[key] = shot
        console.log(id, key, bars.length, 'bars')
      }
      const build = await renderedBuild(page)
      if (output.build) assert.deepEqual(output.build,build)
      output.build = build
      assert.deepEqual(errors,[])
      await page.close()
    }
    output.fieldSelectors=await fieldSelectorReadout(context,base,renderedBuild,output.build)
  } finally {feed.destroy(); await context.close()}
  const bytes = Buffer.from(JSON.stringify(output)), file = process.env.PINE_CROSS_MARKET_RECEIPT
  if (file) await writeFile(file, gzipSync(bytes, {level: 9}))
  else assert.equal(sha(bytes), sha(gunzipSync(await input('pine-site-taiwan-cross-market-fills-20261203-workspace.json.gz'))))
}

module.exports = {captureCrossMarket}
