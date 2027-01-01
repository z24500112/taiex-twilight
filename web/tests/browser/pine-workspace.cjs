const assert = require('node:assert/strict')
const { existsSync, readFileSync, writeFileSync } = require('node:fs')
const { resolve } = require('node:path')
const { gunzipSync } = require('node:zlib')
const { createHash } = require('node:crypto')
const { chromium } = require('playwright')
const { parseTrades, tradeLedger, plottedTradeAmounts } = require('../../scripts/pine-trade-ledger.mjs')
const { sameNumericValue } = require('./pine-logs.cjs')
const { parseChartExport } = require('./pine-test-browser.cjs')
const { PNG } = require(resolve(require.resolve('playwright-core/package.json'),'../lib/utilsBundle.js'))

// Inspect the composited stock page, away from the legend and price labels.
// Blend the native ink with the site's dark background in this screenshot.
function assertCandlePathInk(bytes,version){
  const image=PNG.sync.read(bytes),counts=new Map()
  for(let y=Math.floor(image.height*0.24);y<image.height-30;y++)
    for(let x=Math.ceil(image.width*0.12);x<image.width*0.8;x++){
      const value=image.data.readUIntBE((y*image.width+x)*4,3)
      counts.set(value,(counts.get(value)??0)+1)
    }
  const [background]=[...counts].sort((a,b)=>b[1]-a[1])[0]
  function matches(color,alpha){
    const channels=[16,8,0].map(shift=>Math.round(((color>>shift)&255)*alpha+((background>>shift)&255)*(1-alpha)))
    let n=0
    for(const [rgb,count] of counts)if([16,8,0].every((shift,i)=>Math.abs(((rgb>>shift)&255)-channels[i])<=2))n+=count
    return n
  }
  for(const color of [0x304ffe,0xff6d00])
    assert.ok(matches(color,version<=3?166/255:1)>=15,'Missing line ink on the stock page, v'+version+' #'+color.toString(16))
  if(version>=5)for(const alpha of [0.15,1])
    assert.ok(matches(0xd50000,alpha)>=15,'Missing diamond ink on the stock page, v'+version+' opacity '+alpha)
}

function hasPolylineStrokes(bytes) {
  const {width,height,data}=PNG.sync.read(bytes)
  let straight=0,curved=0
  for(let y=Math.floor(height*0.13);y<height-25;y++){
    for(let x=0;x<width-55;x++){
      const color=data.readUIntBE(4*(y*width+x),3)
      if(color===0xd81b60)straight++
      if(color===0x00897b)curved++
    }
  }
  return straight>=10 && curved>=10
}

// The right-hand chart of the native two-chart image contains this study.
// Count its colored strokes apart from the labels in the right scale gutter.
function displaySingleInk(bytes,native=false) {
  const im=PNG.sync.read(bytes), w=im.width, h=im.height
  if(native)assert.deepEqual([w,h],[812,625])
  const colors=['e91e63','ff9800','00bfa5','536dfe','aeea00','ab47bc','00b0ff'].map(s=>parseInt(s,16))
  const crop=(left,right,top,bottom)=>{
    const counts=new Map()
    for(let y=top;y<bottom;y++)for(let x=left;x<right;x++){
      const rgb=im.data.readUIntBE((w*y+x)*4,3)
      if(colors.includes(rgb))counts.set(rgb,(counts.get(rgb)??0)+1)
    }
    return colors.map(c=>(counts.get(c)??0)>=12)
  }
  return native?{pane:crop(411,637,390,500),scale:crop(717,791,390,500)}:{
    pane:crop(Math.floor(w*.4),Math.floor(w*.84),Math.floor(h*.22),h-24),
    scale:crop(w-57,w-3,Math.floor(h*.22),h-24)}
}

// TestPineWorkspaceBrowser supplies an isolated, authenticated Go server and DB.
const base = process.env.PINE_QA_URL
const cookie = JSON.parse(process.env.PINE_QA_COOKIES || '[]')
const strategy = [
  '//@version=6', 'strategy("成交核對", overlay=true)',
  'if bar_index == 3', '    strategy.entry("多單", strategy.long, qty=2)',
  'if bar_index == 9', '    strategy.close("多單")',
].join('\n')

// The archived UI suite replays previously captured scripts across versions.
// Only its isolated Playwright page uses the historical version setting.
async function enableArchivedScripts(page) {
  await page.addInitScript(()=>addEventListener('DOMContentLoaded',()=>{
    document.querySelector('meta[name="pine-chart-version"]')?.remove()
  },{once:true}))
}

async function verify(browser, mobile) {
  const context = await browser.newContext({ timezoneId:'UTC',
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 } })
  const errors = []
  const diagnostics = []
  try {
    await context.addCookies(cookie)
    const page = await context.newPage()
    if(process.env.PINE_QA_SCOPE!=='taiwan-v6')await enableArchivedScripts(page)
    page.setDefaultTimeout(40000)
    page.on('pageerror', e => errors.push(e.message))
    page.on('console', message => { if (message.type() === 'error') diagnostics.push(message.text().slice(0, 500)) })
    page.on('dialog', dialog => dialog.accept())
    await page.goto(base + '/?symbol=2330&mode=daily&date_mode=fixed&date=2026-03-02')
    const open = page.getByRole('button', { name: '進階分析', exact: true })
    const watch = page.getByRole('button', { name: '加入自選', exact: true })
    // A phone's page (docs/stock-phone.md) has the button under 更多.
    const openAnalysis = async date => {
      if (mobile) await page.getByRole('button', { name: '更多', exact: true }).click()
      await open.waitFor()
      if (date) assert.equal(await page.getByLabel('研究分析日期').inputValue(), date)
      await open.click()
    }
    if (!mobile) {
      await open.waitFor()
      assert.ok(await open.evaluate((el) => el.nextElementSibling?.textContent === '加入自選'))
      const buttonBox = await open.boundingBox(), watchBox = await watch.boundingBox()
      assert.ok(buttonBox.x < watchBox.x && Math.abs(buttonBox.y - watchBox.y) < 2)
    }
    await openAnalysis()
    const dialog = page.getByRole('dialog', { name: '進階分析', exact: true })
    const apply = dialog.getByRole('button', { name: '套用到圖表' })
    const editor = dialog.getByRole('textbox', { name: 'Pine Script 原始碼' })
    assert.match(await dialog.locator('#pine-version-hint').textContent(),/\/\/@version=6/)
    assert.equal(await editor.getAttribute('aria-describedby'),'pine-version-hint')
    const study = dialog.locator('.pine-studies')
    async function waitForResult(locator) {
      await Promise.race([locator.waitFor(), dialog.getByRole('alert').waitFor().then(async () => {
        throw Error('Pine chart diagnostic: ' + await dialog.getByRole('alert').textContent())
      })])
    }
    await apply.click()
    await waitForResult(study.getByText('20 期均線', { exact: true }))
    assert.ok(await dialog.locator('canvas').count() > 0)
    // The fixture closes advance by one per session, ending at 145. The actual
    // chart legend therefore shows 135.5 for length 20 and 140.5 for length 10.
    const legend = dialog.locator('.pine-canvas')
    await legend.getByText(/^135\.50*$/).waitFor()
    if(process.env.PINE_QA_SCOPE==='taiwan-v6'){
      const openWindow=dialog.getByRole('button',{name:'資料視窗',exact:true})
      await openWindow.click()
      const dataWindow=dialog.getByRole('region',{name:'資料視窗',exact:true})
      await dataWindow.getByText(/^135\.50*$/).first().waitFor()
      await dataWindow.getByRole('button',{name:'關閉',exact:true}).click()
      assert.equal(await openWindow.getAttribute('aria-expanded'),'false')
      const matrix=await page.request.get(base+'/pine-coverage.csv')
      assert.equal(matrix.status(),200)
      const [, ...lines]=(await matrix.text()).trimEnd().split(/\r?\n/)
      assert.ok(lines.length>1000&&lines.every(line=>line.startsWith('"6",')))
      const loaded=await renderedPineBuild(page)
      const {coverageCSV,taiwanPineReleaseScope}=await import('../../scripts/pine-coverage.mjs')
      const expected=coverageCSV(loaded.runtime_sha256,{...taiwanPineReleaseScope,rendererHash:loaded.renderer_sha256})
      assert.ok((await matrix.body()).equals(Buffer.from(expected)),'The published CSV must describe the exact bundles the chart loaded')
      assert.equal(await page.locator('meta[name="pine-chart-version"]').getAttribute('content'),'6')
      const legacy=[1,2,3,4,5].map(version=>[version,'// copyright\n//@version='+version+'\n'+
        (version===5?'indicator':'study')+'("legacy")\nplot(close)'])
      legacy.push([1,'study("//@version=6")\nplot(close)'])
      for(const [version,source] of legacy){
        await editor.fill(source)
        await apply.click()
        await dialog.getByRole('alert').filter({hasText:'這份圖表腳本是 Pine v'+version}).waitFor()
        assert.equal(await editor.inputValue(),source)
        assert.ok(await study.getByText('20 期均線',{exact:true}).isVisible())
      }
      const source='// copyright\n//@version=6\nindicator("台股收盤價",overlay=true)\nplot(close)'
      await editor.fill(source)
      await apply.click()
      await waitForResult(study.getByText('台股收盤價',{exact:true}))
      await legend.getByText(/^145\.00*$/).waitFor()
      assert.equal(await editor.inputValue(),source)
      const history = require('../../../testdata/pine-tv-taiwan-history-buffers-20261129.json')
      for (const [name, position] of [['negative', '第 3 行，第 22 欄'], ['offset-alias', '第 6 行']]) {
        const script = readFileSync(resolve(__dirname, '../../../testdata', history.sources[name].file), 'utf8')
        const native = history.diagnostics.find(item => item.source === name)
        await editor.fill(script)
        await apply.click()
        const alert = dialog.getByRole('alert').filter({hasText: position})
        await alert.waitFor()
        const actual = await alert.textContent()
        assert.ok(actual.includes(native.message.replace(/\s*\(CE/, ' (CE')), actual)
        if (native.stage === 'runtime') assert.ok(actual.includes(native.title.match(/RE\d+/)[0]), actual)
        assert.equal(await editor.inputValue(), script)
      }
      const momentum=require('../../../testdata/pine-tv-taiwan-momentum-20261129.json')
      for(const id of ['roc-bad-name','change-function-frame']){
        const original=readFileSync(resolve(__dirname,'../../../testdata',momentum.sources[id].file),'utf8')
        const native=momentum.diagnostics.find(d=>d.id===id)
        await editor.fill(original)
        await apply.click()
        const fragments=native.stage==='compile'?[...new Set(native.markers.map(m=>m.message))]:
          [native.message,native.title.match(/RE\d+/)[0],native.at,'#main():8']
        const alert=dialog.getByRole('alert').filter({hasText:fragments[0]})
        await alert.waitFor()
        const actual=await alert.textContent()
        for(const part of fragments)assert.ok(actual.includes(part),actual)
        assert.equal(await editor.inputValue(),original)
      }
      const nameSpec=require('../../../testdata/pine-tv-taiwan-script-names-20261202.json')
      const nameDiagnostics=require(resolve(__dirname,'../../../testdata',nameSpec.diagnostics.file))
      const readName=id=>readFileSync(resolve(__dirname,'../../../testdata',nameSpec.sources[id].file),'utf8')
      const {formatNativeNameDiagnostic}=await import('../../scripts/pine-script-names.mjs')
      const declaredNames=readName('declared')
      await editor.fill(declaredNames)
      await apply.click()
      await waitForResult(study.getByText('TW v6 user-declared names',{exact:true}))
      assert.equal(await editor.inputValue(),declaredNames)
      for(const id of ['box-styles','outside-local']){
        const original=readName(id)
        const expected=[...new Set(nameDiagnostics.find(d=>d.id===id).markers.map(formatNativeNameDiagnostic))]
        await editor.fill(original)
        await apply.click()
        const alert=dialog.getByRole('alert').filter({hasText:expected[0]})
        await alert.waitFor()
        const actual=await alert.textContent()
        for(const message of expected)assert.ok(actual.includes(message),actual)
        assert.equal(await editor.inputValue(),original)
      }
      const channels=readFileSync(resolve(__dirname,'../../../testdata/pine-tv-taiwan-drawing-arrays-20261128-boundaries.pine'),'utf8')
      await editor.fill(channels)
      await apply.click()
      await waitForResult(study.getByText('TW v6 channel boundary deletion',{exact:true}))
      assert.equal(await editor.inputValue(),channels)
      const declaredNone=readFileSync(resolve(__dirname,'../../../testdata/pine-tv-taiwan-account-currency-20261128-none-direct.pine'),'utf8')
      await editor.fill(declaredNone)
      await apply.click()
      await waitForResult(study.getByText('TW v6 cancel NONE close direct',{exact:true}))
      await waitForResult(dialog.getByRole('region',{name:'TW v6 cancel NONE close direct交易明細'}).locator('tbody tr').first())
      assert.equal(await editor.inputValue(),declaredNone)
      const libraryIndicator=readFileSync(resolve(__dirname,'../../../testdata/pine-tv-taiwan-relative-v3-20261127-v6.pine'),'utf8')
      await editor.fill(libraryIndicator)
      const [library]=await Promise.all([
        page.waitForResponse(response=>new URL(response.url()).pathname==='/api/v1/pine-libraries/TradingView/RelativeValue/3'),
        apply.click(),
      ])
      assert.equal(library.status(),200)
      await waitForResult(legend.getByText('TW RelativeValue 3 v6',{exact:true}))
      assert.equal(await editor.inputValue(),libraryIndicator)
      await editor.fill(strategy)
      await apply.click()
      const trade=dialog.getByRole('region',{name:'成交核對交易明細'}).locator('tbody tr')
      await waitForResult(trade.first())
      assert.equal(await trade.count(),1)
      assert.equal(await trade.getByRole('cell').nth(5).textContent(),'2')
      // An explicit USD strategy must still request the conversion when the
      // page's default for an unspecified strategy currency is the chart's.
      const usd=readFileSync(resolve(__dirname,'../../../testdata/pine-tv-taiwan-account-currency-20261128-usd-close.pine'),'utf8')
      await editor.fill(usd)
      const [rate]=await Promise.all([
        page.waitForResponse(response=>{
          const url=new URL(response.url())
          return url.pathname.endsWith('/pine-data/TWD')&&url.searchParams.get('function')==='currency_rate'&&url.searchParams.get('field')==='USD'
        }),
        apply.click(),
      ])
      assert.equal(rate.status(),422)
      await dialog.getByRole('alert').filter({hasText:'本站尚無對應的總經或匯率資料集'}).waitFor()
      assert.equal(await editor.inputValue(),usd)
      assert.deepEqual(errors,[])
      return
    }
    await study.getByRole('button', { name: '調整參數' }).click()
    const settings = page.locator('.vela-ind-dialog')
    const length = settings.locator('input:visible').first()
    assert.equal(await length.inputValue(), '20')
    await length.fill('10')
    await length.press('Tab')
    await settings.getByRole('button', { name: '確定', exact: true }).click()
    await settings.waitFor({ state: 'hidden' })
    await legend.getByText(/^140\.50*$/).waitFor()
    await dialog.waitFor()
    await editor.fill('//@version=6\nindicator("bad")\nplot(')
    await apply.click()
    await dialog.getByRole('alert').waitFor()
    assert.equal(await study.getByText('20 期均線', { exact: true }).count(), 1)
    const aboveLimit=readFileSync(resolve(__dirname,'../../../testdata/pine-tv-taiwan-plot-budget-20261126-v6-65.pine'),'utf8')
    await editor.fill(aboveLimit)
    await apply.click()
    const plotDiagnostic=dialog.getByRole('alert').filter({hasText:'RE10140'})
    await plotDiagnostic.waitFor()
    assert.match(await plotDiagnostic.textContent(),/RE10140 · The script creates too many plots \(65\)\. The limit is 64\./)
    for(const [file,message] of [
      ['after','Syntax error: Incorrect hex color'],
      ['hline_series_price',"Cannot call 'hline' with 'price'=series[float]. The argument should be of type: input float"],
    ]){
      const source=readFileSync(resolve(__dirname,`../../../testdata/pine-tv-taiwan-legacy-colors-20261126-${file}.pine`),'utf8')
      await editor.fill(source)
      await apply.click()
      await dialog.getByRole('alert').filter({hasText:message}).waitFor()
    }
    const assignmentStudy=readFileSync(resolve(__dirname,'../../../testdata/pine-tv-taiwan-assignments-20261127-v6.pine'),'utf8')
    await editor.fill(assignmentStudy)
    await apply.click()
    const activeAssignment=study.getByText('TW assignment 6',{exact:true})
    await waitForResult(activeAssignment)
    const nestedAssignment=readFileSync(resolve(__dirname,'../../../testdata/pine-tv-taiwan-assignments-20261127-nested-add-v3.pine'),'utf8')
    await editor.fill(nestedAssignment)
    await apply.click()
    await dialog.getByRole('alert').filter({hasText:"第 5 行，第 1 欄：syntax error at input '='"}).waitFor()
    assert.ok(await activeAssignment.isVisible())
    const referenceDirectory=resolve(__dirname,'../../../testdata')
    const accountFixture=JSON.parse(readFileSync(resolve(referenceDirectory,'pine-tv-taiwan-strategy-account-20261127.json'),'utf8'))
    const invalidReturns=accountFixture.diagnostic
    await editor.fill(readFileSync(resolve(referenceDirectory,invalidReturns.program),'utf8'))
    await apply.click()
    const returnsDiagnostic=dialog.getByRole('alert').filter({hasText:invalidReturns.errors.at(-1).message})
    await returnsDiagnostic.waitFor()
    assert.equal(await returnsDiagnostic.textContent(),invalidReturns.errors.map(e=>'第 '+e.line+' 行，第 '+e.column+' 欄：'+e.message).join('\n'))
    assert.ok(await activeAssignment.isVisible())
    const kdVersion=mobile?1:6
    const kdSource=readFileSync(resolve(referenceDirectory,'pine-tv-taiwan-stochastic-20261127-v'+kdVersion+'.pine'),'utf8')
    await editor.fill(kdSource)
    await apply.click()
    const kdStudy=study.locator('div').filter({hasText:'TW stochastic KD '+kdVersion})
    await waitForResult(kdStudy)
    // On the fixture's steady rise the last close sits 11/12 of the way
    // through the nine-day range and 5/6 of the way through the three-day range.
    await waitForResult(legend.getByText('91.6666666667',{exact:true}).first())
    await kdStudy.getByRole('button',{name:'調整參數'}).click()
    assert.equal(await length.inputValue(),'9')
    await length.fill('3')
    await length.press('Tab')
    await settings.getByRole('button',{name:'確定',exact:true}).click()
    await settings.waitFor({state:'hidden'})
    await waitForResult(legend.getByText('83.3333333333',{exact:true}).first())
    assert.equal(await editor.inputValue(),kdSource)
    const markerVersion=mobile?5:6
    await editor.fill(['//@version='+markerVersion,'indicator("訊號讀值", overlay=true)',
      'plotshape(close+9020, title=shape.triangleup, style=shape.triangleup, location=location.belowbar)'].join('\n'))
    await apply.click()
    await waitForResult(legend.getByText(/^(?:9165|9,165)(?:\.0+)?$/))
    await editor.fill('//@version=4\nstudy("向右位移核對")\nplot(close+8000, "Projected", offset=3)\nplot(close+8100, "Base")')
    await apply.click()
    await waitForResult(legend.getByText(/^(?:8245|8,245)(?:\.0+)?$/))
    const feeVersion=mobile?4:6
    await editor.fill([
      '//@version='+feeVersion,
      'strategy("未平倉損益", default_qty_type=strategy.fixed, default_qty_value=7.75, commission_type=strategy.commission.cash_per_order, commission_value=15)',
      'if bar_index == 3',
      '    strategy.entry("L", strategy.long)',
    ].join('\n'))
    await apply.click()
    const openRow=dialog.getByRole('region',{name:'未平倉損益交易明細'}).locator('tbody tr')
    await waitForResult(openRow)
    const openCells=await openRow.locator('td').allTextContents()
    assert.equal(openCells[3],'持倉中')
    assert.equal(openCells[5],'7')
    assert.equal(Number(openCells[6].replaceAll(',','')),(145-Number(openCells[2]))*7-30)
    await editor.fill(strategy)
    await apply.click()
    const ledger = dialog.getByRole('region', { name: '成交核對交易明細' })
    await waitForResult(ledger.locator('tbody tr').first())
    assert.equal(await ledger.locator('tbody tr').count(), 1)
    const cells = await ledger.locator('tbody tr:first-child td').allTextContents()
    assert.equal(cells[0], '多')
    assert.equal(cells[5], '2')
    assert.ok(Number.isFinite(Number(cells[6].replaceAll(',', ''))))

    const name = mobile ? '手機策略' : '桌面策略'
    await dialog.getByLabel('腳本名稱').fill(name)
    await dialog.getByRole('button', { name: '儲存為新腳本' }).click()
    await dialog.getByText('已另存為新腳本，儲存在我的腳本庫', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '週 K', exact: true }).click()
    assert.equal(await dialog.getByRole('button', { name: '週 K', exact: true }).getAttribute('aria-pressed'), 'true')
    await dialog.getByRole('button', { name: '返回個股', exact: false }).click()
    await openAnalysis('2026-03-02')
    // The library lists every saved script by name in a lightbox.
    await dialog.getByRole('button', { name: /^我的腳本庫（\d+）$/ }).click()
    const library = page.getByRole('dialog', { name: /^我的腳本庫/ })
    await library.getByRole('button', { name: '開啟 ' + name, exact: true }).click()
    await library.waitFor({ state: 'detached' })
    await page.waitForFunction(expected => document.querySelector('[aria-label="Pine Script 原始碼"]')?.value === expected, strategy)
    assert.match(await dialog.getByText(/^目前開啟：/).textContent(), new RegExp(name))
    // Check the calculated cents through the legend's price formatting.
    await editor.fill('//@version=6\nindicator("逐筆與預告")\n[p,v]=request.security_lower_tf(syminfo.tickerid,"1T",[close,volume])\ntotal=array.size(p)*100+array.sum(p)+array.sum(v)/1000+dividends.future_amount\nplot(total*100)')
    await apply.click()
    await waitForResult(legend.getByText(/^(?:34,875|34875)(?:\.0+)?$/))
    await editor.fill('//@version=6\nconst int START = 1 + 2\nindicator("計算區間核對", calc_bars_count=START)\nplot(7000 + bar_index)')
    await apply.click()
    await waitForResult(legend.getByText(/^7002(?:\.0+)?$/))
    const windowStudy=study.locator('div').filter({hasText:'計算區間核對'})
    await windowStudy.getByRole('button',{name:'調整參數'}).click()
    await settings.getByText('計算根數',{exact:true}).waitFor()
    const calculation=settings.locator('input:visible').first()
    assert.equal(await calculation.inputValue(),'3')
    await calculation.fill('5')
    await calculation.press('Tab')
    await settings.getByRole('button',{name:'確定',exact:true}).click()
    await waitForResult(legend.getByText(/^7004(?:\.0+)?$/))
    await apply.click()
    await waitForResult(legend.getByText(/^7004(?:\.0+)?$/))
    const settingsTitle='參數週期及時間核對'
    await editor.fill([
      '//@version=6', 'indicator("'+settingsTitle+'")',
      'frame = input.timeframe("M", "Reference timeframe", options=["W", "M"])',
      'start = input.time(timestamp("27 Feb 2026 09:15 +0800"), "Start time")',
      'level = request.security(syminfo.tickerid, frame, close, lookahead=barmerge.lookahead_off)',
      'frameCode = frame == "M" ? 9100 : frame == "1W" ? 9200 : 0',
      'dateCode = start == timestamp("27 Feb 2026 09:15 +0800") ? 10 : start == timestamp("26 Feb 2026 09:15 +0800") ? 20 : 0',
      'plot(level + frameCode + dateCode)',
    ].join('\n'))
    await apply.click()
    await waitForResult(legend.getByText(/^(?:9,254|9254)(?:\.0+)?$/))
    await study.locator('div').filter({hasText:settingsTitle}).getByRole('button',{name:'調整參數'}).click()
    const dateInput=settings.getByLabel('Start time',{exact:true})
    assert.equal(await dateInput.inputValue(),'2026-02-27')
    const timeInput=settings.locator('input[id$="-time"]')
    assert.equal(await timeInput.inputValue(),'09:15')
    await settings.getByLabel('Reference timeframe',{exact:true}).click()
    const weekOption=page.getByRole('option',{name:'1 週',exact:true})
    assert.equal(await weekOption.getAttribute('data-value'),'1W')
    await weekOption.click()
    await dateInput.fill('2026-02-26')
    await dateInput.press('Tab')
    await settings.getByRole('button',{name:'確定',exact:true}).click()
    await waitForResult(legend.getByText(/^(?:9,364|9364)(?:\.0+)?$/))
    const legacySettingsTitle='舊版來源參數核對'
    await editor.fill([
      '//@version=4', 'study("'+legacySettingsTitle+'")',
      'length = input(defval=3, title="Legacy window")',
      'source = input(defval=close, title="Legacy source", type=input.source)',
      'method = input("SMA", "Legacy method")',
      'project(price) => price + close - open',
      'projected = project(source)',
      'confirmed = security(symbol=syminfo.tickerid, resolution="1W", expression=projected)',
      'plot(10000 + length * 10 + source + confirmed + (method == "EMA" ? 500 : 0))',
    ].join('\n'))
    await apply.click()
    // The last daily close is 145. The preceding complete week opened at
    // 138 and closed at 144. Its high was 145.
    await waitForResult(legend.getByText(/^(?:10,325|10325)(?:\.0+)?$/))
    await study.locator('div').filter({hasText:legacySettingsTitle}).getByRole('button',{name:'調整參數'}).click()
    const legacyWindow=settings.getByLabel('Legacy window',{exact:true})
    assert.equal(await legacyWindow.inputValue(),'3')
    await legacyWindow.fill('5')
    await legacyWindow.press('Tab')
    const legacyMethod=settings.getByLabel('Legacy method',{exact:true})
    await legacyMethod.fill('EMA')
    await legacyMethod.press('Tab')
    await settings.getByLabel('Legacy source',{exact:true}).click()
    await page.getByRole('option',{name:'high',exact:true}).click()
    await settings.getByRole('button',{name:'確定',exact:true}).click()
    await waitForResult(legend.getByText(/^(?:10,847|10847)(?:\.0+)?$/))
    // The last daily fixture close is 145 on Monday. The previous
    // Friday's 144 is the last confirmed weekly close at the cutoff.
    for(const [version,declaration,period,baseValue] of [[4,'study','resolution',9100],[6,'indicator','timeframe',9000]]){
      const title='週期宣告核對 v'+version
      await editor.fill('//@version='+version+'\n'+declaration+'("'+title+'", '+period+'="1W", '+period+'_gaps=false)\nplot('+baseValue+'+close)')
      await apply.click()
      await waitForResult(legend.getByText(new RegExp('^'+(baseValue+144)+'(?:\\.0+)?$')))
      await study.locator('div').filter({hasText:title}).getByRole('button',{name:'調整參數'}).click()
      await settings.getByText('週期',{exact:true}).waitFor()
      await settings.getByText('等待週期收棒',{exact:true}).waitFor()
      await settings.getByRole('button',{name:'取消',exact:true}).click()
    }
    if (!mobile) {
      const directory=resolve(__dirname,'../../../testdata')
      const palette=JSON.parse(readFileSync(resolve(directory,'pine-tv-taiwan-named-palette-20261126.json'),'utf8'))
      for(const version of [1,2,3,4,5,6]) {
        await editor.fill(readFileSync(resolve(directory,palette.programs['P'+version].file),'utf8'))
        await apply.click()
        const title='Taiwan Palette v'+version
        await waitForResult(study.getByText(title,{exact:true}))
        const row=legend.getByText(title,{exact:true}).locator('xpath=ancestor::div[1]')
        await waitForResult(row.getByText(/^161(?:\.0+)?$/))
        const displayed=await row.locator('span[dir=ltr]').evaluateAll(nodes=>nodes.map(node=>({
          value:Number(node.textContent.replaceAll(',','')),color:getComputedStyle(node).color
        })))
        const expected=palette.legend.rgbByVersion[version].map((hex,i)=>({
          value:145+i,color:'rgb('+hex.match(/../g).map(channel=>parseInt(channel,16)).join(', ')+')'
        }))
        assert.deepEqual(displayed.slice(0,expected.length),expected,title+' displayed legend')
      }
    }
    await editor.fill('//@version=6\nindicator("ATR Renko 核對")\nid=ticker.renko(syminfo.tickerid,"ATR",2)\nplot(9500+request.security(id,timeframe.period,close))')
    await apply.click()
    // The daily fixture has a constant four-point true range. The last raw
    // close of 145 leaves the last confirmed Renko brick at 144.
    await waitForResult(legend.getByText(/^9644(?:\.0+)?$/))
    for(const [version,declaration,financial,expected] of [
      [4,'study','financial',9754],
      [6,'indicator','request.financial',9756],
    ]){
      const ticker=version===6?'"TWSE_DLY:2330"':'syminfo.tickerid'
      await editor.fill([
        '//@version='+version, declaration+'("台積電財報核對 v'+version+'")',
        'total='+financial+'('+ticker+',"TOTAL_OPER_EXPENSE","FQ")',
        'ppe='+financial+'('+ticker+',"PPE_TOTAL_NET","FQ")',
        'plot(total==-482294375000 and ppe==3735759826000 ? '+expected+' : 0)',
      ].join('\n'))
      await apply.click()
      await waitForResult(legend.getByText(new RegExp('^'+expected+'(?:\\.0+)?$')))
      const cashPeriod=version===4?'FY':'TTM'
      await editor.fill([
        '//@version='+version, declaration+'("台積電現金流核對 v'+version+'")',
        'operating='+financial+'('+ticker+',"CASH_F_OPERATING_ACTIVITIES","'+cashPeriod+'")',
        'investing='+financial+'('+ticker+',"CASH_F_INVESTING_ACTIVITIES","'+cashPeriod+'")',
        'financing='+financial+'('+ticker+',"CASH_F_FINANCING_ACTIVITIES","'+cashPeriod+'")',
        'fresh='+financial+'('+ticker+',"CASH_F_OPERATING_ACTIVITIES","FY",gaps=barmerge.gaps_on)',
        'plot(operating==2274975625000 and investing==-1144393407000 and financing==-440344692000 and na(fresh) ? '+(expected+10)+' : 0)',
      ].join('\n'))
      await apply.click()
      await waitForResult(legend.getByText(new RegExp('^'+(expected+10)+'(?:\\.0+)?$')))
    }
    for(const version of [5,6]){
      await editor.fill([
        '//@version='+version, 'indicator("台美政策利率核對 v'+version+'")',
        'tw = request.economic("tw", "intr")',
        'us = request.economic("us", "intr")',
        'missing = request.economic("TW", "NFP", ignore_invalid_symbol=true)',
        '[t,o,h,l,c,v] = request.security("ECONOMICS:USINTR","1D",[time_close,open,high,low,close,volume])',
        'twClose = request.security("ECONOMICS:TWINTR","1D",close)',
        'cpi = request.economic("US", "CPI")',
        'payroll = request.economic("US", "NFP")',
        'cpiClose = request.security("ECONOMICS:USCPI","1D",close)',
        'payrollClose = request.security("ECONOMICS:USNFP","1D",close)',
        'verified = t == '+Date.parse('2026-01-29T00:00:00Z')+' and na(v) and o == us and h == us and l == us and c == us and twClose == tw and cpi == 325.252 and payroll == 130000 and cpiClose == cpi and payrollClose == payroll',
        'plot(na(missing) and verified ? '+(9800+version)+' + tw + us * 4 : na)',
      ].join('\n'))
      await apply.click()
      await waitForResult(legend.getByText(new RegExp('^'+(9817+version)+'(?:\\.0+)?$')))
      await editor.fill([
        '//@version='+version, 'indicator("台灣物價與失業率核對 v'+version+'")',
        'cpi = request.economic("TW", "CPI")',
        'inflation = request.economic("TW", "IRYY")',
        'unemployment = request.economic("TW", "UR")',
        'cpiClose = request.security("ECONOMICS:TWCPI","1D",close)',
        'inflationClose = request.security("ECONOMICS:TWIRYY","1D",close)',
        'unemploymentClose = request.security("ECONOMICS:TWUR","1D",close)',
        'verified = cpi == 110.2 and inflation == 0.69 and unemployment == 3.36 and cpiClose == cpi and inflationClose == inflation and unemploymentClose == unemployment',
        'plot(verified ? '+(9830+version)+' : na)',
      ].join('\n'))
      await apply.click()
      await waitForResult(legend.getByText(new RegExp('^'+(9830+version)+'(?:\\.0+)?$')))
    }
    await editor.fill([
      '//@version=6', 'indicator("台積電實際 EPS 核對")',
      'plot(request.earnings(syminfo.tickerid, earnings.actual))',
    ].join('\n'))
    await apply.click()
    await waitForResult(legend.getByText(/^19\.50*$/))
    await editor.fill([
      '//@version=6', 'indicator("自訂時段核對")', 'schedule = "0900-1000,1200-1250:23456"',
      'plot((time_close("1D", schedule) - time("1D", schedule)) / 60000)',
    ].join('\n'))
    await apply.click()
    await waitForResult(legend.getByText(/^230(?:\.0+)?$/))
    if(!mobile){
      await dialog.getByRole('button',{name:'5 分',exact:true}).click()
      await editor.fill([
        '//@version=6','indicator("低週期邊界核對")',
        '[starts, previous] = request.security_lower_tf(syminfo.tickerid, "2", [time, close[1]])',
        '[delayedStarts, delayedPrevious] = request.security_lower_tf("TWSE_DLY:2330", "2", [time, close[1]])',
        'delayedID = request.security("TWSE_DLY:2330", "2", syminfo.tickerid)',
        'missing = request.security_lower_tf("TWSE_DLY:PINEPARITYZZINVALID", "2", close, ignore_invalid_symbol=true)',
        'sample = array.size(starts) > 0 ? array.size(starts)*1000+array.first(previous) : na',
        'delayedSample = array.size(delayedStarts) > 0 ? array.size(delayedStarts)*1000+array.first(delayedPrevious) : na',
        'plot(delayedID == "TWSE_DLY:2330" and na(missing) and delayedSample[1] == sample[1] ? sample[1] : na)',
      ].join('\n'))
      await apply.click()
      await waitForResult(legend.getByText(/^3103(?:\.0+)?$/))
      await dialog.getByRole('button',{name:'日 K',exact:true}).click()
      const terms=Array.from({length:50},(_,i)=>'request.security("", timeframe.period, close + '+i+')')
      const requests=['//@version=6','indicator("請求上限核對")',
        'plot('+terms.join(' + ')+'==8475?6624:0)'].join('\n')
      const requestLimit=dialog.getByLabel('資料請求上限')
      assert.equal(await requestLimit.inputValue(),'40')
      await editor.fill(requests)
      await apply.click()
      const limitError=dialog.getByRole('alert')
      await limitError.waitFor()
      assert.match(await limitError.textContent(),/too many unique request.*Limit: 40/)
      await requestLimit.selectOption('64')
      await apply.click()
      await waitForResult(legend.getByText(/^6624(?:\.0+)?$/))
      await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date=2026-11-20')
      await openAnalysis()
      await editor.fill('//@version=6\nindicator("台積電日量")\nif barstate.islast and (volume!=87546393 or volume[1]!=52868314 or volume[2]!=45304225 or open!=2035 or high!=2060 or low!=1970 or close!=2000)\n    runtime.error("2330 OHLCV")\nplot(volume%1000)')
      await apply.click()
      await waitForResult(legend.getByText(/^393(?:\.0+)?$/))
      console.log('TWSE:2330 2026-11-18..20 Pine volume 45304225, 52868314, 87546393; last OHLC 2035, 2060, 1970, 2000.')
      for(const version of [5,6]){
        const circles=await page.evaluateHandle(()=>{
          const ctx=CanvasRenderingContext2D.prototype,arc=ctx.arc,points=[]
          ctx.arc=function(x,y,...args){
            if(this.fillStyle==='#e040fb'){
              if(points.length&&x<=points.at(-1)[0])points.length=0
              points.push([x,y])
            }
            return arc.call(this,x,y,...args)
          }
          return {points,restore:()=>{ctx.arc=arc}}
        })
        try{
          const file='pine-tv-taiwan-signal-markers-20261127-absolute-v'+version+'.pine'
          await editor.fill(readFileSync(resolve(referenceDirectory,file),'utf8'))
          await apply.click()
          await waitForResult(study.getByText('TW absolute boolean '+version,{exact:true}))
          await page.waitForFunction(state=>state.points.length>=4,circles)
          const heights=await circles.evaluate(state=>state.points.map(p=>p[1]))
          // The three saved November sessions all closed below their opening price.
          const levels=[...new Set(heights)].sort((a,b)=>a-b)
          assert.equal(levels.length,2,'Both prices must have visible circles')
          assert.deepEqual(heights.slice(-3),Array(3).fill(levels[1]),'The latest three circles must be on the lower line')
        }finally{
          await circles.evaluate(state=>state.restore())
          await circles.dispose()
        }
      }
      const arrows=await page.evaluateHandle(()=>{
        const ctx=CanvasRenderingContext2D.prototype,rect=ctx.fillRect,widths=new Set()
        ctx.fillRect=function(x,y,w,h){
          if(this.fillStyle==='#00bcd4'&&h===1)widths.add(w)
          return rect.call(this,x,y,w,h)
        }
        return {widths,restore:()=>{ctx.fillRect=rect}}
      })
      try{
        await editor.fill(readFileSync(resolve(referenceDirectory,'pine-tv-taiwan-marker-glyphs-20261127-sizes-v6.pine'),'utf8'))
        await apply.click()
        await waitForResult(study.getByText('TW stock arrow sizes 6',{exact:true}))
        await page.waitForFunction(state=>state.widths.size>=2,arrows)
      }finally{
        await arrows.evaluate(state=>state.restore())
        await arrows.dispose()
      }
      const tableSource=readFileSync(resolve(__dirname,'../../../testdata/pine-tv-taiwan-tables-20261126-v4-style-single.pine'),'utf8')
      await editor.fill(tableSource)
      await apply.click()
      await waitForResult(study.getByText('Pine Taiwan Table Borders 4',{exact:true}))
      // The native table fixture supplies separate frame, border, and header colors.
      // Inspect the composited chart, including any detached drawing canvases.
      const screenshot=await legend.screenshot({animations:'disabled'})
      const missingColors=await page.evaluate(async ({png,colors})=>{
        const bytes=Uint8Array.from(atob(png),byte=>byte.charCodeAt(0))
        const image=await createImageBitmap(new Blob([bytes],{type:'image/png'}))
        const ctx=new OffscreenCanvas(image.width,image.height).getContext('2d')
        ctx.drawImage(image,0,0)
        const {data}=ctx.getImageData(0,0,image.width,image.height)
        image.close()
        const remaining=new Set(colors)
        for(let i=0;i<data.length&&remaining.size;i+=4){
          if(data[i+3]===255)remaining.delete((data[i]<<16)|(data[i+1]<<8)|data[i+2])
        }
        return [...remaining].map(color=>'#'+color.toString(16).padStart(6,'0'))
      },{png:screenshot.toString('base64'),colors:[0xa47634,0x1b848a,0x245d64]})
      assert.deepEqual(missingColors,[],'The native v4 table should paint its frame, border and header on the chart')
      const overlapSource=readFileSync(resolve(__dirname,'../../../testdata/pine-tv-taiwan-tables-20261126-v6-merge-overlap.pine'),'utf8')
      const painted=await page.evaluateHandle(()=>{
        const text=new Set(), ctx=CanvasRenderingContext2D.prototype, draw=ctx.fillText
        ctx.fillText=function(value,...args){
          if(value==='First'||value==='Second')text.add(value)
          return draw.call(this,value,...args)
        }
        return {text,restore:()=>{ctx.fillText=draw}}
      })
      try{
        await editor.fill(overlapSource)
        await apply.click()
        await waitForResult(study.getByText('Pine Taiwan Table Merge Overlap 6',{exact:true}))
        await page.waitForFunction(state=>state.text.has('First'),painted)
        assert.deepEqual(await painted.evaluate(state=>[...state.text]),['First'])
      }finally{
        await painted.evaluate(state=>state.restore())
        await painted.dispose()
      }
      console.log('Pine table canvas: v4 frame, border and header colors match; v6 paints only the uncovered anchor.')
      // Native v6 named and numeric controls produced identical chart pane images.
      const expectedFonts=[14,8,10,14,20,36,14,8,10]
      for(const suffix of ['v6','numeric-v6']){
        const typography=await page.evaluateHandle(()=>{
          const ctx=CanvasRenderingContext2D.prototype,paint=ctx.fillText
          const cells=new Map()
          ctx.fillText=function(text,x,y,...rest){
            if(/^[1-9]$/.test(text)&&this.textAlign==='center'&&this.textBaseline==='middle'&&
               this.fillStyle==='#ffffff'){
              const px=this.font.match(/([\d.]+)px/)
              if(px)cells.set(text,[Number(px[1]),x,y])
            }
            return paint.call(this,text,x,y,...rest)
          }
          return {cells,restore:()=>{ctx.fillText=paint}}
        })
        try{
          const file='../../../testdata/pine-tv-taiwan-panel-constants-20261126-'+suffix+'.pine'
          await editor.fill(readFileSync(resolve(__dirname,file),'utf8'))
          await apply.click()
          await waitForResult(study.getByText('TW panel anchors 6',{exact:true}))
          await page.waitForFunction(state=>state.cells.size===9,typography)
          const cells=await typography.evaluate(state=>Array.from({length:9},(_,i)=>state.cells.get(String(i+1))))
          assert.deepEqual(cells.map(cell=>cell[0]),expectedFonts,suffix+' table font sizes')
          for(let i=0;i<9;i++){
            if(i%3!==2)assert.ok(cells[i][1]<cells[i+1][1],suffix+' horizontal anchor order')
            if(i<6)assert.ok(cells[i][2]<cells[i+3][2],suffix+' vertical anchor order')
          }
          const remove=study.getByRole('button',{name:'移除 TW panel anchors 6',exact:true})
          await remove.click()
          await remove.waitFor({state:'detached'})
        }finally{
          await typography.evaluate(state=>state.restore())
          await typography.dispose()
        }
      }
      const tableReferences=JSON.parse(readFileSync(resolve(__dirname,'../../../testdata/pine-tv-taiwan-panel-constants-20261126.json'),'utf8'))
      for(const version of [4,5]){
        const ref=tableReferences.numericControls.find(c=>c.version===version)
        await editor.fill(readFileSync(resolve(__dirname,'../../../testdata',ref.program),'utf8'))
        await apply.click()
        await dialog.getByRole('alert').filter({hasText:ref.diagnostic.message}).waitFor()
      }
      console.log('Taiwan Pine table font sizes and all nine anchors painted correctly, and native v4/v5 argument errors appeared in the editor.')
      const crossDir=resolve(__dirname,'../../../testdata')
      const crossFixture=JSON.parse(readFileSync(resolve(crossDir,'pine-tv-taiwan-cross-ranges-20261127.json'),'utf8'))
      const invalidWidth=crossFixture.diagnostics.find(ref=>ref.version===4&&ref.program.endsWith('-zero-v4.pine'))
      await editor.fill(readFileSync(resolve(crossDir,invalidWidth.program),'utf8'))
      await apply.click()
      await dialog.getByRole('alert').filter({hasText:invalidWidth.code+' · '+invalidWidth.native}).waitFor()
      const crossSource=crossFixture.captures.find(ref=>ref.version===6&&ref.frame==='daily')
      await editor.fill(readFileSync(resolve(crossDir,crossSource.program),'utf8'))
      await apply.click()
      await waitForResult(study.getByText('TW crossing ranges 6',{exact:true}))
      const sessionCases=JSON.parse(readFileSync(resolve(crossDir,'pine-tv-taiwan-session-flags-20261127.json'),'utf8'))
      const oldSession=sessionCases.diagnostics.find(ref=>ref.version===3)
      await editor.fill(readFileSync(resolve(crossDir,oldSession.program),'utf8'))
      await apply.click()
      await dialog.getByRole('alert').filter({hasText:oldSession.message}).waitFor()
      await editor.fill(['//@version=6','indicator("台股前一交易日")',
        'plot((session.ismarket[1] ? 100 : 0) + (session.isfirstbar_regular[1] ? 10 : 0) + (session.islastbar_regular[1] ? 1 : 0))'].join('\n'))
      await apply.click()
      await waitForResult(legend.getByText(/^111(?:\.0+)?$/))
      const first=Date.parse('2026-11-20T09:30:00+08:00'),later=Date.parse('2026-11-20T12:30:00+08:00')
      await page.evaluate(start=>{Date.now=()=>start},first)
      const stamps=[]
      page.on('request',request=>{
        const q=new URL(request.url()).searchParams
        if(q.get('function')==='forecast' && q.get('field')==='earnings')stamps.push(Number(q.get('as_of')))
      })
      await page.route('**/pine-tape/**', async route=>{
        // This await occurs after execute() starts, before its Pine branch
        // reads the next report. A newer report is now public in the fixture.
        await page.evaluate(now=>{Date.now=()=>now},later)
        await route.continue()
      })
      await editor.fill('//@version=6\nindicator("初算時間")\na=request.security_lower_tf("","10T",close)\nx=barstate.islast ? earnings.future_eps : na\nplot(x+array.size(a)*0)')
      await apply.click()
      await waitForResult(legend.getByText(/^8\.250*$/))
      assert.equal(await page.evaluate(()=>Date.now()),later)
      await apply.click()
      await waitForResult(legend.getByText(/^9\.50*$/))
      assert.deepEqual(stamps,[first,later])
    }
    assert.deepEqual(errors, [])
  } catch (e) {
    const page = context.pages()[0]
    const text = page && await page.locator('.pine-workspace').allInnerTexts().catch(() => [])
    throw new Error([e.message, ...errors, ...diagnostics, ...(text || [])].join('\n').slice(0, 4000), { cause: e })
  } finally { await context.close() }
}

async function verifyLiveRequestedUpdate(browser) {
  const context=await browser.newContext({viewport:{width:1440,height:900}})
  const date='2026-11-20',time=Date.parse(date+'T09:35:00+08:00'),minute=60_000
  const row=(start,width,volume,forming)=>({date,session:'regular',source:'sampled',
    open:100,high:100,low:100,close:100,volume,forming,missing:false,revision:1,
    start:new Date(start).toISOString(),end:new Date(start+width*minute).toISOString()})
  let primaryVolume=20,requestedVolume=20
  try{
    await context.addCookies(cookie)
    const page=await context.newPage()
    await page.clock.install({time})
    await page.route(url=>url.pathname==='/api/v1/realtime/candles/2330',route=>{
      const timeframe=new URL(route.request().url()).searchParams.get('interval')
      const items=timeframe==='5'?[row(time-5*minute,5,20,false),row(time,5,primaryVolume,true)]:
        [row(time-minute,1,15,false),row(time,1,requestedVolume,true)]
      return route.fulfill({json:{date,items,source:'sampled',server_time:new Date(time+10_000).toISOString()}})
    })
    await page.goto(base+'/?view=realtime&symbol=2330&mode=intraday&date_mode=latest&interval=5')
    await page.getByRole('button',{name:'進階分析',exact:true}).click()
    const dialog=page.getByRole('dialog',{name:'進階分析',exact:true})
    assert.match(await dialog.locator('.pine-header').innerText(),new RegExp('分析截止 '+date))
    const editor=dialog.getByRole('textbox',{name:'Pine Script 原始碼'})
    await editor.fill([
      '//@version=6','indicator("低週期即時更新核對")',
      'volumes = request.security_lower_tf(syminfo.tickerid, "2", volume)',
      'plot(volume + array.sum(volumes) + (barstate.isrealtime ? 100 : 0))',
    ].join('\n'))
    await dialog.getByRole('button',{name:'套用到圖表'}).click()
    const legend=dialog.locator('.pine-canvas')
    await legend.getByText(/^(?:55|155)(?:\.0+)?$/).waitFor({timeout:15000})

    requestedVolume=22
    // The primary API sends the exact same OHLCV. Only the source's next
    // snapshot supplies a new volume to the live script.
    await page.clock.fastForward(10_001)
    await legend.getByText(/^157(?:\.0+)?$/).waitFor({timeout:10000})

    await editor.fill([
      '//@version=6','strategy("待成交市價單核對", calc_on_every_tick=true, margin_long=0)',
      'volumes = request.security_lower_tf(syminfo.tickerid, "2", volume)',
      'total = array.sum(volumes)',
      'varip bool submitted = false',
      'if barstate.isrealtime and total >= 39 and not submitted',
      '    strategy.entry("pending", strategy.long, qty=1)',
      '    submitted := true',
      'plot(200 + total + (strategy.position_size != 0 ? 100 : 0))',
    ].join('\n'))
    await dialog.getByRole('button',{name:'套用到圖表'}).click()
    await legend.getByText(/^237(?:\.0+)?$/).waitFor({timeout:15000})

    requestedVolume=24
    await page.clock.fastForward(10_001)
    await legend.getByText(/^239(?:\.0+)?$/).waitFor({timeout:10000})
    requestedVolume=26
    await page.clock.fastForward(10_001)
    await legend.getByText(/^241(?:\.0+)?$/).waitFor({timeout:10000})
    primaryVolume=21
    await page.clock.fastForward(10_001)
    await legend.getByText(/^341(?:\.0+)?$/).waitFor({timeout:10000})
  }finally{await context.close()}
}

async function renderedPineBuild(page) {
  const assets=await page.evaluate(()=>performance.getEntriesByType('resource').map(r=>r.name))
  const module=assets.find(url=>/^\/assets\/PineWorkspace-.*\.js$/.test(new URL(url).pathname))
  assert.ok(module && new URL(module).origin===new URL(page.url()).origin)
  const digest=async url=>{
    const response=await page.request.get(url)
    assert.ok(response.ok(),url)
    return createHash('sha256').update(await response.body()).digest('hex')
  }
  return {runtime_sha256:await digest(base+'/pine-runtime.js'),renderer_sha256:await digest(module)}
}

async function verifyTaiwanReadouts(browser,v6Only=false) {
  const directory=resolve(__dirname,'../../../testdata')
  const load=(file)=>readFileSync(resolve(directory,file))
  const checked=(file,hash)=>{
    const bytes=load(file)
    assert.equal(createHash('sha256').update(bytes).digest('hex'),hash,file)
    return bytes
  }
  const fixture=JSON.parse(load('pine-tv-taiwan-stochastic-20261127-inputs.json'))
  const kd=JSON.parse(checked(fixture.fixture,fixture.fixture_sha256))
  const site=JSON.parse(checked(kd.site.file,kd.site.sha256))
  const history=site.site.stockHistory,recent=site.site.recentVolumes
  const rows=JSON.parse(gunzipSync(checked(history.file,history.sha256))).prices
  const prices=new Map(rows.map(row=>[row.date,row]))
  for(const row of JSON.parse(checked(recent.file,recent.sha256)))prices.set(row.date,row)
  const context=await browser.newContext({viewport:{width:1440,height:900}})
  try{
    await context.addCookies(cookie)
    const page=await context.newPage()
    if(!v6Only)await enableArchivedScripts(page)
    let analysisDate=fixture.cutoff
    let historyStart=''
    await page.route(url=>url.pathname==='/api/v1/prices/2330'&&url.searchParams.get('volume_basis')==='twse_non_block',route=>{
      const cutoff=new URL(route.request().url()).searchParams.get('end')
      assert.equal(cutoff,analysisDate)
      return route.fulfill({json:{items:[...prices.values()].filter(row=>row.date>=historyStart&&row.date<=cutoff)}})
    })
    await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+fixture.cutoff)
    await page.getByRole('button',{name:'進階分析',exact:true}).click()
    const dialog=page.getByRole('dialog',{name:'進階分析',exact:true})
    const editor=dialog.getByRole('textbox',{name:'Pine Script 原始碼'})
    const candlePathsName='pine-tv-taiwan-candle-paths-20261127.json'
    const candlePaths=JSON.parse(load(candlePathsName))
    async function verifyPlot(ref,inspectInk){
      const source=checked(ref.program,ref.source_sha256).toString('utf8')
      const csv=gunzipSync(checked(ref.file,ref.packed_sha256))
      assert.equal(createHash('sha256').update(csv).digest('hex'),ref.csv_sha256)
      const cutoff=Date.parse(analysisDate+'T09:00:00+08:00')
      const row=parseChartExport(csv,['Plot',...ref.columns],{includeVolume:false}).find(r=>r.bar.time===cutoff)
      assert.ok(row,ref.program)
      const title=source.match(/^(?:study|indicator|library)\("([^"]+)"/m)[1]
      await editor.fill(source)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const legend=dialog.locator('.pine-canvas').getByText(title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      await legend.nth(ref.columns.length-1).waitFor({state:'attached'})
      const values=(await legend.allTextContents()).map(s=>s==='∅'?null:Number(s.replaceAll(',','').replace('−','-')))
      assert.deepEqual(values,row.values.slice(1),title)
      assert.equal(await editor.inputValue(),source)
      if(inspectInk){
        // The legend updates before the next canvas paint on a freshly opened chart.
        const until=Date.now()+5000
        for(;;){
          const pixels=await dialog.locator('.pine-canvas').screenshot({animations:'disabled'})
          try{assertCandlePathInk(pixels,ref.version);break}
          catch(error){
            if(Date.now()>=until)throw error
            await page.waitForTimeout(80)
          }
        }
      }
      await dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+title,exact:true}).click()
      return {id:ref.id,version:ref.version,source_sha256:ref.source_sha256,csv_sha256:ref.csv_sha256,time:row.bar.time,values}
    }
    if(v6Only){
      assert.equal(candlePaths.cutoff,analysisDate)
      const cases=[]
      for(const ref of candlePaths.captures.filter(c=>c.version===6))cases.push(await verifyPlot(ref,true))
      assert.equal(cases.length,2)
      if(process.env.PINE_V6_PATH_RECEIPT)writeFileSync(process.env.PINE_V6_PATH_RECEIPT,JSON.stringify({
        ...await renderedPineBuild(page),fixture:candlePathsName,fixture_sha256:createHash('sha256').update(load(candlePathsName)).digest('hex'),
        cutoff:analysisDate,cases
      },null,2)+'\n')
      const currency=JSON.parse(load('pine-tv-taiwan-currency-codes-20261128.json'))
      const snapshot=JSON.parse(gunzipSync(checked(currency.site.file,currency.site.sha256)))
      async function openDaily(cutoff,snapshot){
        if(snapshot){
          prices.clear()
          for(const row of snapshot.instruments.find(stock=>stock.symbol==='2330').bars)prices.set(row.date,row)
        }
        analysisDate=cutoff
        await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+cutoff)
        await page.getByRole('button',{name:'進階分析',exact:true}).click()
      }
      const boxFixture='pine-tv-taiwan-range-boxes-20261129.json'
      const boxBytes=load(boxFixture), boxes=JSON.parse(boxBytes)
      await openDaily(boxes.through,JSON.parse(gunzipSync(checked(boxes.market.file,boxes.market.sha256))))
      const boxRef=boxes.captures.find(c=>c.id==='range-2330-1D')
      const applySource=async ref=>{
        const source=checked(ref.file,ref.sha256).toString('utf8')
        await editor.fill(source)
        await dialog.getByRole('button',{name:'套用到圖表'}).click()
        assert.equal(await editor.inputValue(),source)
        return source.match(/^indicator\("([^"]+)"/m)[1]
      }
      async function readStudy(source, ref, titles) {
        const raw=gunzipSync(checked(ref.file,ref.packed_sha256))
        assert.equal(createHash('sha256').update(raw).digest('hex'),ref.csv_sha256)
        const expected=parseChartExport(raw,titles,{includeVolume:false,allowExtra:true,studyBlock:true}).at(-1)
        const title=await applySource(source)
        const legend=dialog.locator('.pine-canvas').getByText(title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
        await legend.nth(titles.length-1).waitFor({state:'attached'})
        const values=(await legend.allTextContents()).map(s=>s.trim()==='∅'?null:Number(s.replaceAll(',','').replace('−','-')))
        assert.deepEqual(values,expected.values)
        return {id:ref.id,csv_sha256:ref.csv_sha256,time:expected.bar.time,values}
      }
      const drawn=await readStudy(boxes.sources.range,boxRef,boxes.titles.range)
      const changeFile='pine-tv-taiwan-change-history-20261129.json'
      const changeBytes=load(changeFile),change=JSON.parse(changeBytes)
      const changed=await readStudy(change.source,change.captures.find(c=>c.id==='change-2330-1D'),change.titles)
      const diagnostics=[]
      for(const d of boxes.diagnostics){
        await applySource(boxes.sources[d.source])
        const native=d.code+' · '+d.message+'（第 '+d.stack[0].line+' 行）'
        const alert=dialog.getByRole('alert').filter({hasText:native})
        await alert.waitFor({state:'visible'})
        diagnostics.push({source:d.source,message:await alert.innerText()})
      }
      if(process.env.PINE_RANGE_BOX_RECEIPT)writeFileSync(process.env.PINE_RANGE_BOX_RECEIPT,JSON.stringify({
        ...await renderedPineBuild(page),fixture:boxFixture,fixture_sha256:createHash('sha256').update(boxBytes).digest('hex'),
        ...drawn,diagnostics,changeHistory:{fixture:changeFile,fixture_sha256:createHash('sha256').update(changeBytes).digest('hex'),...changed}
      },null,2)+'\n')
      const volume=JSON.parse(load('pine-tv-taiwan-volume-indicators-20261128.json'))
      await openDaily(volume.through,JSON.parse(gunzipSync(checked(volume.site.file,volume.site.sha256))))
      const volumeSource=checked(volume.source.file,volume.source.sha256).toString('utf8')
      const volumeTitle=volumeSource.match(/^indicator\("([^"]+)"/m)[1]
      await editor.fill(volumeSource)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const volumeStudy=dialog.locator('.pine-studies div').filter({hasText:volumeTitle})
      const volumeLegend=dialog.locator('.pine-canvas').getByText(volumeTitle,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      const displayNumber=new Intl.NumberFormat('en-US',{maximumFractionDigits:volume.precision,useGrouping:false})
      for(const ref of volume.captures.filter(r=>r.timeframe==='1D'&&!r.id.endsWith('-repeat'))){
        if(ref.settings==='short'){
          await volumeStudy.getByRole('button',{name:'調整參數'}).click()
          const settings=page.locator('.vela-ind-dialog')
          const controls=settings.locator('input:visible')
          for(const [i,key] of ['Length','Calculated bars'].entries()){
            const field=controls.nth(i)
            assert.equal(await field.inputValue(),String(volume.settings.default[key]))
            await field.fill(String(volume.settings.short[key]))
            await field.press('Tab')
          }
          await settings.getByRole('button',{name:'確定',exact:true}).click()
        }
        const raw=gunzipSync(checked(ref.file,ref.packed_sha256))
        assert.equal(createHash('sha256').update(raw).digest('hex'),ref.csv_sha256)
        const native=parseChartExport(raw,['Plot',...volume.columns],{includeVolume:false}).at(-1)
        assert.equal(native.bar.time,ref.last)
        const expected=native.values.slice(1).map(n=>n===null?null:Number(displayNumber.format(n)))
        const first=volumeLegend.first()
        await first.filter({hasText:new RegExp('^'+expected[0]+'(?:\\.0+)?$')}).waitFor()
        const actual=(await volumeLegend.allTextContents()).map(s=>s==='∅'?null:Number(s.replaceAll(',','').replace('−','-')))
        assert.deepEqual(actual,expected,volumeTitle+' · '+ref.settings)
        assert.equal(await editor.inputValue(),volumeSource)
      }
      await volumeStudy.getByRole('button',{name:'移除 '+volumeTitle,exact:true}).click()
      const modes=JSON.parse(load('pine-tv-taiwan-calculation-modes-20261128.json'))
      const peer=JSON.parse(gunzipSync(checked(modes.sites['2317'].file,modes.sites['2317'].sha256))).instruments[0]
      const peerPrices=url=>url.pathname==='/api/v1/prices/2317'&&url.searchParams.get('volume_basis')==='twse_non_block'
      const servePeer=route=>{
        assert.equal(new URL(route.request().url()).searchParams.get('end'),modes.through)
        return route.fulfill({json:{items:peer.bars}})
      }
      await page.route(peerPrices,servePeer)
      const tickerOptions=JSON.parse(load('pine-tv-taiwan-equity-ticker-options-20261128.json'))
      const matrix=tickerOptions.sources.matrix, matrixSource=checked(matrix.file,matrix.sha256).toString('utf8')
      const matrixTitle=matrixSource.match(/^indicator\("([^"]+)"/m)[1]
      await editor.fill(matrixSource)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const matrixStudy=dialog.locator('.pine-studies div').filter({hasText:matrixTitle})
      const matrixLegend=dialog.locator('.pine-canvas').getByText(matrixTitle,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      for(const id of ['2330-1D-chart','2317-1D-1W']){
        const ref=tickerOptions.captures.find(c=>c.id===id)
        if(ref.period){
          await matrixStudy.getByRole('button',{name:'調整參數'}).click()
          const settings=page.locator('.vela-ind-dialog')
          await settings.getByLabel('Issuer',{exact:true}).click()
          await page.getByRole('option',{name:ref.issuer,exact:true}).click()
          await settings.getByLabel('Peer period',{exact:true}).click()
          await page.getByRole('option',{name:'1 週',exact:true}).click()
          await settings.getByRole('button',{name:'確定',exact:true}).click()
        }
        const raw=gunzipSync(checked(ref.file,ref.sha256))
        assert.equal(createHash('sha256').update(raw).digest('hex'),ref.csv_sha256)
        const columns=tickerOptions.columns.matrix
        const expected=parseChartExport(raw,columns,{includeVolume:false,allowExtra:true}).at(-1).values
        await matrixLegend.nth(columns.length-1).waitFor({state:'attached'})
        if(ref.period){
          // Hon Hai's Friday and weekly bars share a close. Wait for the
          // weekly open so the intermediate daily redraw cannot satisfy this check.
          const peerOpen=columns.indexOf('Peer open')
          await matrixLegend.nth(peerOpen).filter({hasText:new RegExp('^'+expected[peerOpen]+'(?:\\.0+)?$')}).waitFor({state:'attached'})
        }
        const displayed=(await matrixLegend.allTextContents()).map(s=>s.trim()==='∅'?null:Number(s.replaceAll(',','').replace('−','-')))
        assert.deepEqual(displayed,expected,id)
        assert.equal(await editor.inputValue(),matrixSource)
      }
      await matrixStudy.getByRole('button',{name:'移除 '+matrixTitle,exact:true}).click()
      const endpoints=JSON.parse(load('pine-tv-taiwan-chart-endpoints-20261128.json'))
      const clocks=JSON.parse(load('pine-tv-taiwan-timestamps-20261128.json'))
      const polylines=JSON.parse(load('pine-tv-taiwan-polylines-20261128.json'))
      const collection=JSON.parse(load('pine-tv-taiwan-polyline-collection-20261128.json'))
      const allocation=JSON.parse(load('pine-tv-taiwan-polyline-allocation-20261128.json'))
      const displayFixture='pine-tv-taiwan-display-20261128.json'
      const displaySpec=JSON.parse(load(displayFixture)), displayCases=[]
      const openWindow=dialog.getByRole('button',{name:'資料視窗',exact:true})
      for(const id of ['singles','unions-low','unions-high','minus-low','minus-high','aliases','aliases-off','equality']){
        const ref=displaySpec.captures.find(c=>c.id===id), program=displaySpec.sources[ref.source]
        const source=checked(program.file,program.sha256).toString('utf8')
        const title=source.match(/^indicator\("([^"]+)"/m)[1]
        await editor.fill(source)
        await dialog.getByRole('button',{name:'套用到圖表'}).click()
        const canvas=dialog.locator('.pine-canvas')
        const legend=canvas.getByText(title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
        await legend.nth(ref.ui.legend.length-1).waitFor({state:'attached'})
        const values=(await legend.allTextContents()).map(s=>s.trim())
        assert.deepEqual(values,ref.ui.legend,id)
        let ink
        if(id==='singles'){
          const native=displaySingleInk(checked(ref.image.file,ref.image.sha256),true)
          assert.deepEqual(native,{pane:[false,true,false,false,false,false,true],scale:[false,false,true,false,false,false,true]})
          const until=Date.now()+5000
          for(;;){
            ink=displaySingleInk(await canvas.screenshot({animations:'disabled'}))
            if(JSON.stringify(native)===JSON.stringify(ink))break
            if(Date.now()>=until)assert.deepEqual(ink,native,'Pine pane and price-scale destinations')
            await page.waitForTimeout(80)
          }
        }
        await openWindow.click()
        const panel=dialog.getByRole('region',{name:'資料視窗',exact:true})
        await panel.getByText('DS ordinal',{exact:true}).waitFor()
        const rows=await panel.locator('.vela-dw-row').evaluateAll(elements=>elements.flatMap(el=>{
          const name=el.querySelector('.vela-dw-label').textContent
          return name.startsWith('DS ')?[name+' '+el.querySelector('.vela-dw-value').textContent]:[]
        }))
        const dataWindow=title+' ('+ref.calculatedBars+') '+rows.join(' ')
        assert.equal(dataWindow,ref.ui.dataWindow,id)
        assert.equal(await editor.inputValue(),source)
        displayCases.push({id,source_sha256:program.sha256,csv_sha256:ref.csv_sha256,time:ref.last,legend:values,dataWindow,...(ink&&{ink})})
        await openWindow.click()
        await dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+title,exact:true}).click()
      }
      if(process.env.PINE_DISPLAY_LEGEND_RECEIPT)writeFileSync(process.env.PINE_DISPLAY_LEGEND_RECEIPT,JSON.stringify({
        ...await renderedPineBuild(page),fixture:displayFixture,fixture_sha256:createHash('sha256').update(load(displayFixture)).digest('hex'),
        cutoff:analysisDate,cases:displayCases
      },null,2)+'\n')
      for(const [spec,id] of [[endpoints,'main-1D-13'],[endpoints,'shared-1D-13'],[clocks,'1D-36'],[clocks,'historical-1D'],
        [polylines,'vertices-1D'],[polylines,'deleted-1D'],[polylines,'retention-1D'],[polylines,'order-quiet'],[polylines,'order-arrayroot'],
        [collection,'r5'],[collection,'r8'],[collection,'drop-both'],[collection,'double-r5'],
        [allocation,'pinned-anchor'],[allocation,'interleave']]){
        const ref=spec.captures.find(c=>c.id===id),program=spec.sources[ref.source]
        const source=checked(program.file,program.sha256).toString('utf8')
        const title=source.match(/^indicator\("([^"]+)"/m)[1]
        const csv=gunzipSync(checked(ref.file,ref.packed_sha256)), columns=spec.columns[ref.source]
        assert.equal(createHash('sha256').update(csv).digest('hex'),ref.csv_sha256)
        const last=parseChartExport(csv,columns,{includeVolume:false,allowExtra:true,studyBlock:true}).at(-1).values
        const expected=ref.source==='vertices'?[last[columns.indexOf('PG close')]]:last
        await editor.fill(source)
        await dialog.getByRole('button',{name:'套用到圖表'}).click()
        const legend=dialog.locator('.pine-canvas').getByText(title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
        await legend.nth(expected.length-1).waitFor({state:'attached'})
        const shown=(await legend.allTextContents()).map(v=>v.trim()==='∅'?null:Number(v.replaceAll(',','').replace('−','-')))
        assert.deepEqual(shown,expected,id)
        assert.equal(await editor.inputValue(),source)
        if(ref.source==='vertices'){
          assert.ok(hasPolylineStrokes(checked(polylines.image.file,polylines.image.sha256)))
          const canvas=dialog.locator('.pine-canvas'),until=Date.now()+5000
          while(!hasPolylineStrokes(await canvas.screenshot({animations:'disabled'}))){
            assert.ok(Date.now()<until,'Expected both native polyline stroke colors in the stock chart')
            await page.waitForTimeout(80)
          }
        }
        await dialog.locator('.pine-studies div').filter({hasText:title}).getByRole('button',{name:'移除 '+title,exact:true}).click()
      }
      const emptyFirst=polylines.sources['unguarded-3']
      await editor.fill(checked(emptyFirst.file,emptyFirst.sha256).toString('utf8'))
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      await dialog.getByRole('alert').filter({hasText:/RE10108.*Error on bar 0:.*第 20 行/}).waitFor()
      console.log('V6 polyline daily legends and the empty-list diagnostic matched TradingView.')
      const invalidClock=clocks.sources['text-isoZ']
      await editor.fill(checked(invalidClock.file,invalidClock.sha256).toString('utf8'))
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      await dialog.getByRole('alert').filter({hasText:'timestamp(s): unrecognized datetime format (CE10275)'}).waitFor()
      console.log('V6 numeric and string timestamps matched the native daily legend and compiler diagnostic.')
      console.log('V6 chart and same-symbol request histories matched the native daily chart legend.')
      console.log('V6 ticker options matched all 52 native chart fields on TSMC daily and requested Hon Hai weekly candles.')
      const growth = JSON.parse(load('pine-tv-taiwan-fiscal-growth-20261129.json'))
      const growthSource = checked(growth.sources.strict.file,growth.sources.strict.sha256).toString('utf8')
      await editor.fill(growthSource)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      await dialog.getByRole('alert').filter({hasText:growth.diagnostics[0].message}).waitFor()
      assert.equal(await editor.inputValue(),growthSource)
      const margins=JSON.parse(load('pine-tv-taiwan-profit-margins-20261128.json'))
      const strict=margins.sources.strict
      await editor.fill(checked(strict.file,strict.sha256).toString('utf8'))
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      await dialog.getByRole('alert').filter({hasText:margins.diagnostics[0].message}).waitFor()
      const marginProgram=margins.sources.precision, marginSource=checked(marginProgram.file,marginProgram.sha256).toString('utf8')
      const marginTitle=marginSource.match(/^indicator\("([^"]+)"/m)[1]
      await editor.fill(marginSource)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const marginStudy=dialog.locator('.pine-studies div').filter({hasText:marginTitle})
      await marginStudy.getByRole('button',{name:'調整參數'}).click()
      const marginSettings=page.locator('.vela-ind-dialog')
      await marginSettings.getByLabel('Issuer',{exact:true}).click()
      await page.getByRole('option',{name:'TPEX:6488',exact:true}).click()
      await marginSettings.getByRole('button',{name:'確定',exact:true}).click()
      const ref=margins.captures.find(c=>c.id==='precision-6488-1D')
      const nativeProfit=gunzipSync(checked(ref.file,ref.packed_sha256))
      assert.equal(createHash('sha256').update(nativeProfit).digest('hex'),ref.csv_sha256)
      const marginColumns=margins.columns.precision, rawProfit=parseChartExport(nativeProfit,marginColumns,{includeVolume:false,allowExtra:true}).at(-1)
      const marginValues=dialog.locator('.pine-canvas').getByText(marginTitle,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      await marginValues.nth(marginColumns.indexOf('Weekly gross')).filter({hasText:/^19\.68837086/}).waitFor({state:'attached'})
      const marginNumber=new Intl.NumberFormat('en-US',{maximumFractionDigits:margins.precision,useGrouping:false})
      assert.deepEqual((await marginValues.allTextContents()).map(v=>Number(v.replaceAll(',','').replace('−','-'))),
        rawProfit.values.map(v=>Number(marginNumber.format(v))))
      assert.equal(await editor.inputValue(),marginSource)
      await marginStudy.getByRole('button',{name:'移除 '+marginTitle,exact:true}).click()
      console.log('V6 profitability inputs, strict error, daily results and requested weekly margins matched the native chart.')
      const costs=JSON.parse(load('pine-tv-taiwan-revenue-costs-20261128.json'))
      const costSource=checked(costs.sources.costs.file,costs.sources.costs.sha256).toString('utf8')
      const costTitle=costSource.match(/^indicator\("([^"]+)"/m)[1]
      await editor.fill(costSource)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const costStudy=dialog.locator('.pine-studies div').filter({hasText:costTitle})
      await costStudy.getByRole('button',{name:'調整參數'}).click()
      const costSettings=page.locator('.vela-ind-dialog')
      await costSettings.getByLabel('Issuer',{exact:true}).click()
      await page.getByRole('option',{name:'TPEX:6488',exact:true}).click()
      await costSettings.getByRole('button',{name:'確定',exact:true}).click()
      const costRef=costs.captures.find(c=>c.id==='costs-6488-1D-300')
      const costCSV=gunzipSync(checked(costRef.file,costRef.packed_sha256))
      assert.equal(createHash('sha256').update(costCSV).digest('hex'),costRef.csv_sha256)
      const costColumns=costs.columns.costs
      const nativeCosts=parseChartExport(costCSV,costColumns,{includeVolume:false,allowExtra:true}).at(-1).values
      const costLegend=dialog.locator('.pine-canvas').getByText(costTitle,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      await costLegend.nth(costColumns.indexOf('GROSS_MARGIN FQ off')).filter({hasText:/^19\.68837085/}).waitFor({state:'attached'})
      const shown=await costLegend.allTextContents()
      assert.equal(shown.length,costColumns.length)
      for(const [i,title] of costColumns.entries()){
        // The historic half-year filing that TradingView carries predates the site snapshot.
        if(title.includes(' FH'))continue
        const value=shown[i].trim()
        assert.equal(value==='∅'?null:Number(value.replaceAll(',','').replace('−','-')),
          nativeCosts[i]===null?null:Number(marginNumber.format(nativeCosts[i])),title)
      }
      assert.equal(await editor.inputValue(),costSource)
      await costStudy.getByRole('button',{name:'移除 '+costTitle,exact:true}).click()
      console.log('V6 quarterly, annual and trailing costs matched the GlobalWafers native chart, including missing event bars.')
      for(const id of ['2330-1D','strategy-13']){
        const c=modes.captures.find(c=>c.id===id),ref=modes.sources[c.source]
        const source=checked(ref.file,ref.sha256).toString('utf8')
        const title=source.match(/^(?:indicator|strategy)\("([^"]+)"/m)[1]
        const columns=modes[c.source+'Columns']
        const raw=gunzipSync(checked(c.chartExport.file,c.chartExport.packed_sha256))
        assert.equal(createHash('sha256').update(raw).digest('hex'),c.chartExport.csv_sha256)
        const last=parseChartExport(raw,['Plot',...columns],{includeVolume:false}).at(-1)
        await editor.fill(source)
        await dialog.getByRole('button',{name:'套用到圖表'}).click()
        const values=dialog.locator('.pine-canvas').getByText(title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
        await values.nth(columns.length-1).waitFor({state:'attached'})
        assert.deepEqual((await values.allTextContents()).map(v=>Number(v.replaceAll(',','').replace('−','-'))),last.values.slice(1))
        assert.equal(await editor.inputValue(),source)
        if(c.trades){
          const trades=tradeLedger(gunzipSync(checked(c.trades.file,c.trades.packed_sha256)))
          const lines=dialog.getByRole('region',{name:title+'交易明細'}).locator('tbody tr')
          await lines.last().waitFor()
          assert.equal(await lines.count(),trades.length)
          for(const [i,trade] of trades.entries())assert.ok((await lines.nth(i).innerText()).includes(trade.entryId))
        }
        await dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+title,exact:true}).click()
      }
      await page.unroute(peerPrices,servePeer)
      const library=JSON.parse(load('pine-tv-taiwan-calculation-modes-20261128-library.json'))
      const libraryChart=library.captures.find(c=>c.chart==='TWSE_DLY:2330')
      await verifyPlot({...libraryChart,columns:library.columns,program:library.source.file,
        source_sha256:library.source.sha256,packed_sha256:libraryChart.sha256},false)
      for(const d of modes.diagnostics){
        const ref=modes.sources[d.source]
        await editor.fill(checked(ref.file,ref.sha256).toString('utf8'))
        await dialog.getByRole('button',{name:'套用到圖表'}).click()
        await dialog.getByRole('alert').filter({hasText:'第 '+d.line+' 行，第 '+d.column+' 欄：'+d.message+' ('+d.code+')'}).waitFor()
      }
      await openDaily(currency.through,snapshot)
      const original=checked(currency.source.file,currency.source.sha256).toString('utf8')
      const csv=gunzipSync(checked(currency.export.file,currency.export.sha256))
      assert.equal(createHash('sha256').update(csv).digest('hex'),currency.export.csv_sha256)
      const columns=csv.toString('utf8').split(/\r?\n/,1)[0].split(',').filter(n=>n.startsWith('Chart ')||n.startsWith('CV '))
      const closing=parseChartExport(csv,columns,{includeVolume:false,allowExtra:true}).at(-1)
      assert.equal(closing.bar.time,currency.export.last)
      await editor.fill(original)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const legend=dialog.locator('.pine-canvas').getByText('TW currency codes v6',{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      await legend.nth(columns.length-1).waitFor({state:'attached'})
      assert.deepEqual((await legend.allTextContents()).map(s=>Number(s.replaceAll(',',''))),closing.values)
      assert.equal(await editor.inputValue(),original)
      await dialog.locator('.pine-studies').getByRole('button',{name:'移除 TW currency codes v6',exact:true}).click()
      const extremes=JSON.parse(load('pine-tv-taiwan-equity-extremes-20261128.json'))
      const equitySnapshot=JSON.parse(gunzipSync(checked(extremes.site.file,extremes.site.sha256)))
      await openDaily(extremes.through,equitySnapshot)
      const formatEquity=new Intl.NumberFormat('en-US',{maximumFractionDigits:12,useGrouping:false})
      async function checkEquity(fixture,ref,cutoffs){
        const program=checked(ref.source.file,ref.source.sha256).toString('utf8')
        const title=program.match(/^strategy\("([^"]+)"/m)[1]
        const columns=[...fixture.columns,...(ref.additionalColumns??[])]
        const native=parseChartExport(gunzipSync(checked(ref.chart.file,ref.chart.sha256)),columns,{includeVolume:false,allowExtra:true})
        const trades=tradeLedger(gunzipSync(checked(ref.trades.file,ref.trades.sha256)))
        for(const cutoff of cutoffs){
          if(cutoff!==analysisDate)await openDaily(cutoff)
          if(ref.trades.marginCalls!==undefined){
            const reference=await page.request.get(base+'/api/v1/instruments/2330?date='+cutoff)
            assert.ok(reference.ok())
            const prior=native.findLast(row=>row.bar.time<Date.parse(cutoff+'T09:00:00+08:00'))
            assert.equal((await reference.json()).pine_reference_price,prior.bar.close)
          }
          const expected=native.find(r=>r.bar.time===Date.parse(cutoff+'T09:00:00+08:00')).values
          await editor.fill(program)
          await dialog.getByRole('button',{name:'套用到圖表'}).click()
          const values=dialog.locator('.pine-canvas').getByText(title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
          await values.nth(columns.length-1).waitFor({state:'attached'})
          const actual=(await values.allTextContents()).map(s=>s.trim()==='∅'?null:Number(s.replaceAll(',','').replace('−','-')))
          assert.equal(actual.length,expected.length)
          expected.forEach((value,i)=>assert.equal(actual[i],value===null?null:Number(formatEquity.format(value)),title+' · '+cutoff+' · '+columns[i]))
          assert.equal(await editor.inputValue(),program)
          if(cutoff===fixture.through){
            const ledger=dialog.getByRole('region',{name:title+'交易明細'})
            const lines=ledger.locator('tbody tr')
            await lines.last().waitFor()
            assert.equal(await lines.count(),trades.length)
            const headers=await ledger.getByRole('columnheader').allTextContents()
            const cols=['方向','進場價','出場價','數量','進場訊號','出場訊號'].map(h=>headers.indexOf(h))
            assert.ok(cols.every(i=>i>=0))
            const cells=await lines.evaluateAll(rows=>rows.map(row=>Array.from(row.cells,cell=>cell.textContent)))
            for(const [i,t] of trades.entries())
              assert.deepEqual(cols.map(j=>cells[i][j]),[t.side==='long'?'多':'空',String(t.entryPrice),t.open?'—':String(t.exitPrice),
                String(t.qty),t.entryId,t.open?'—':t.exitId],title+' trade '+(i+1))
            if(columns.includes('Previous profit')){
              const amounts=plottedTradeAmounts(columns,native.map(row=>row.values))
              const money=['損益','手續費','最大有利變動','最大不利變動'].map(h=>headers.indexOf(h))
              const format=new Intl.NumberFormat('zh-TW',{minimumFractionDigits:2,maximumFractionDigits:2})
              assert.ok(money.every(i=>i>=0))
              assert.equal(amounts.length,cells.length)
              for(const [i,t] of amounts.entries())
                assert.deepEqual(money.map(j=>cells[i][j]),[t.pnl,t.commission,t.maxRunup,t.maxDrawdown?-t.maxDrawdown:0].map(n=>format.format(n)),title+' amounts '+(i+1))
            }
          }
          await dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+title,exact:true}).click()
        }
      }
      for(const ref of extremes.captures){
        const cutoffs=ref.kind==='fees'?['2025-09-15',extremes.through]:[extremes.through]
        await checkEquity(extremes,ref,cutoffs)
      }
      const arithmetic=JSON.parse(load('pine-tv-taiwan-equity-arithmetic-20261128.json'))
      assert.deepEqual(arithmetic.site,extremes.site)
      for(const ref of arithmetic.captures){
        // Check the amplified floating-point difference and the first
        // unequal partial entry fee at their original analysis dates.
        const cutoffs=ref.kind==='fees'?['2025-09-08','2026-05-08',arithmetic.through]:[arithmetic.through]
        await checkEquity(arithmetic,ref,cutoffs)
      }
      const margin=JSON.parse(load('pine-tv-taiwan-margin-calls-20261128.json'))
      assert.deepEqual(margin.site,extremes.site)
      for(const ref of margin.captures){
        const cutoffs=ref.kind==='close-fee'?['2026-04-17',margin.through]:[margin.through]
        await checkEquity(margin,ref,cutoffs)
      }
      await openDaily(currency.through,snapshot)
      const shares=JSON.parse(load('pine-tv-taiwan-common-shares-20261128.json'))
      assert.equal(shares.through,analysisDate)
      assert.equal(shares.site.sha256,currency.site.sha256)
      const {queries}=JSON.parse(checked(shares.after.file,shares.after.sha256))
      await page.route(url=>url.pathname.startsWith('/api/v1/pine-data/') && url.searchParams.get('field')===shares.field,route=>{
        const url=new URL(route.request().url()), ticker=decodeURIComponent(url.pathname.split('/').at(-1)).replace(/^TWSE:/,'TWSE_DLY:')
        const query=queries.find(q=>q.ticker===ticker && q.end===url.searchParams.get('end') && q.period===url.searchParams.get('period'))
        assert.equal(url.searchParams.get('function'),'financial')
        assert.ok(query,url.href)
        return route.fulfill({status:query.status,json:query.body})
      })
      const balances=JSON.parse(load('pine-tv-taiwan-balance-sheets-20261128.json'))
      const balanceAPI=JSON.parse(gunzipSync(checked(balances.api.after.file,balances.api.after.sha256)))
      const balanceURL=url=>url.pathname.startsWith('/api/v1/pine-data/') &&
        url.searchParams.get('function')==='financial' && balances.fields.includes(url.searchParams.get('field'))
      await page.route(balanceURL,route=>{
        const url=new URL(route.request().url()),q=url.searchParams
        const ticker=decodeURIComponent(url.pathname.split('/').at(-1)).replace(/^TWSE_DLY:/,'TWSE:')
        const reply=balanceAPI.find(r=>r.ticker===ticker && r.field===q.get('field') && r.period===q.get('period') && r.end===q.get('end'))
        assert.ok(reply,url.href)
        return route.fulfill({status:reply.status,json:reply.body})
      })
      const balanceCases=balances.captures.filter(c=>['2330-fq','2330-fh','2317-fy','6488-fq','0050-fy'].includes(c.id))
      assert.equal(balanceCases.length,5)
      const honHai=balances.componentCaptures.find(ref=>ref.issuer==='TWSE:2317')
      for(const ref of [...shares.captures,...balanceCases,honHai]){
        if(ref===honHai){
          await page.unroute(balanceURL)
          await openDaily(balances.through,snapshot)
        }
        const program=checked(ref.source.file,ref.source.sha256).toString('utf8')
        const title=program.match(/indicator\("([^"]+)"/)[1], precision=Number(program.match(/precision=(\d+)/)[1])
        const bytes=gunzipSync(checked(ref.file,ref.sha256))
        assert.equal(createHash('sha256').update(bytes).digest('hex'),ref.csv_sha256)
        const last=parseChartExport(bytes,ref.columns,{includeVolume:false,allowExtra:true}).at(-1)
        assert.equal(last.bar.time,closing.bar.time)
        await editor.fill(program)
        await dialog.getByRole('button',{name:'套用到圖表'}).click()
        const values=dialog.locator('.pine-canvas').getByText(title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
        await values.nth(ref.columns.length-1).waitFor({state:'attached'})
        const displayed=(await values.allTextContents()).map(s=>s.trim()==='∅'?null:Number(s.replaceAll(',','').replace('−','-')))
        for(const [i,column] of ref.columns.entries()){
          if(column==='Profile shares')continue
          if(ref!==honHai && ref.issuer && ref.issuer!=='TWSE:0050' && ref.period!=='FH' && i>=3){
            const field=column.split(' ')[0]
            const sampled=['TOTAL_ASSETS','TOTAL_NON_CURRENT_ASSETS','TOTAL_NON_CURRENT_LIABILITIES','TOTAL_LIABILITIES']
            if(ref.issuer==='TWSE:2330')sampled.push('CASH_N_EQUIVALENTS','PPE_TOTAL_NET')
            if(!sampled.includes(field))continue
          }
          const value=last.values[i]
          assert.equal(displayed[i],value===null?null:Number(value.toFixed(precision)),title+' · '+column)
        }
        assert.equal(await editor.inputValue(),program)
        await dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+title,exact:true}).click()
      }
      console.log('TWSE:2317 v6 financial components matched all 29 native closing values on the 2330 chart using the authenticated site API.')
      const ratios=JSON.parse(load('pine-tv-taiwan-balance-ratios-20261128.json'))
      const ratioSource=checked(ratios.sources.strict.file,ratios.sources.strict.sha256).toString('utf8')
      const strictHonHai=ratios.captures.find(c=>c.source==='strict'&&c.ticker==='TWSE:2317'&&c.period==='FQ')
      const ratioBytes=gunzipSync(checked(strictHonHai.file,strictHonHai.packed_sha256))
      assert.equal(createHash('sha256').update(ratioBytes).digest('hex'),strictHonHai.csv_sha256)
      const expectedRatio=parseChartExport(ratioBytes,ratios.columns.strict,{includeVolume:false,allowExtra:true}).at(-1)
      await editor.fill(ratioSource)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const ratioTitle='TW v6 strict balance ratios'
      const ratioStudy=dialog.locator('.pine-studies div').filter({hasText:ratioTitle})
      await ratioStudy.getByRole('button',{name:'調整參數'}).click()
      const ratioSettings=page.locator('.vela-ind-dialog')
      await ratioSettings.getByLabel('Issuer',{exact:true}).click()
      await page.getByRole('option',{name:'TWSE:2317',exact:true}).click()
      await ratioSettings.getByRole('button',{name:'確定',exact:true}).click()
      // The financial endpoint reads the independent Hon Hai statements seeded in PostgreSQL.
      const ratioLegend=dialog.locator('.pine-canvas').getByText(ratioTitle,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      await ratioLegend.nth(3).filter({hasText:String(expectedRatio.values[3])}).waitFor({state:'attached'})
      const readouts=(await ratioLegend.allTextContents()).map(s=>s.trim()==='∅'?null:Number(s.replaceAll(',','').replace('−','-')))
      assert.deepEqual(readouts,expectedRatio.values.map(v=>v===null?null:Number(v.toFixed(16))))
      assert.equal(await editor.inputValue(),ratioSource)
      await dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+ratioTitle,exact:true}).click()
      const precision=JSON.parse(load('pine-tv-taiwan-financial-precision-20261128.json'))
      const precisionSource=checked(precision.sources.ratios.file,precision.sources.ratios.sha256).toString('utf8')
      const weekly=precision.captures.find(ref=>ref.id==='2317-1W-13')
      const weeklyBytes=gunzipSync(checked(weekly.file,weekly.packed_sha256))
      assert.equal(createHash('sha256').update(weeklyBytes).digest('hex'),weekly.csv_sha256)
      const weeklyClose=parseChartExport(weeklyBytes,precision.columns.ratios,{includeVolume:false,allowExtra:true}).at(-1)
      await dialog.getByRole('button',{name:'週 K',exact:true}).click()
      await editor.fill(precisionSource)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const precisionTitle='TW v6 financial precision'
      const precisionStudy=dialog.locator('.pine-studies div').filter({hasText:precisionTitle})
      await precisionStudy.getByRole('button',{name:'調整參數'}).click()
      await ratioSettings.getByLabel('Issuer',{exact:true}).click()
      await page.getByRole('option',{name:'TWSE:2317',exact:true}).click()
      await ratioSettings.getByRole('button',{name:'確定',exact:true}).click()
      const weeklyValues=dialog.locator('.pine-canvas').getByText(precisionTitle,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      await weeklyValues.nth(4).filter({hasText:String(weeklyClose.values[4])}).waitFor({state:'attached'})
      const displayedWeekly=(await weeklyValues.allTextContents()).map(s=>s.trim()==='∅'?null:Number(s.replaceAll(',','').replace('−','-')))
      assert.deepEqual(displayedWeekly,weeklyClose.values.map(v=>v===null?null:Number(v.toFixed(16))))
      assert.equal(await editor.inputValue(),precisionSource)
      await dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+precisionTitle,exact:true}).click()
      await dialog.getByRole('button',{name:'日 K',exact:true}).click()
      const holderFixture='pine-tv-taiwan-holder-profiles-20261128.json'
      const holderBytes=load(holderFixture), holders=JSON.parse(holderBytes)
      const market=JSON.parse(gunzipSync(checked(holders.after.file,holders.after.sha256)))
      const stocks=new Map(market.instruments.map(row=>[row.symbol,row]))
      await page.route(url=>url.pathname==='/api/v1/pine-calendar',route=>{
        const q=new URL(route.request().url()).searchParams
        return route.fulfill({json:{items:market.calendar.filter(d=>d.date>=q.get('from')&&d.date<=q.get('to'))}})
      })
      await page.route(url=>/^\/api\/v1\/(instruments|prices|pine-adjustments)\//.test(url.pathname),route=>{
        const url=new URL(route.request().url()),[kind,key]=url.pathname.split('/').slice(-2)
        const stock=stocks.get(decodeURIComponent(key).split(':').at(-1))
        if(!stock)return route.fallback()
        const {bars,adjustments,...listing}=stock
        if(kind==='instruments')return route.fulfill({json:listing})
        if(kind==='pine-adjustments')return route.fulfill({status:adjustments.status,json:adjustments.response})
        if(url.searchParams.get('volume_basis')!=='twse_non_block')return route.fallback()
        assert.equal(url.searchParams.get('end'),holders.through)
        return route.fulfill({json:{items:bars}})
      })
      const program=checked(holders.source.file,holders.source.sha256).toString('utf8'), holderReadouts=[]
      for(const ref of holders.captures){
        const code=ref.chart.split(':')[1], raw=gunzipSync(checked(ref.file,ref.sha256))
        assert.equal(createHash('sha256').update(raw).digest('hex'),ref.csv_sha256)
        const expected=parseChartExport(raw,holders.columns,{includeVolume:false,allowExtra:true}).at(-1)
        await page.goto(base+'/?symbol='+code+'&mode=daily&date_mode=fixed&date='+holders.through)
        await page.getByRole('button',{name:'進階分析',exact:true}).click()
        await editor.fill(program)
        await dialog.getByRole('button',{name:'套用到圖表'}).click()
        const values=dialog.locator('.pine-canvas').getByText('TW reported shareholders v6',{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
        await values.nth(holders.columns.length-1).waitFor({state:'attached'})
        const actual=(await values.allTextContents()).map(s=>s.trim()==='∅'?null:Number(s.replaceAll(',','').replace('−','-')))
        assert.equal(actual.length,holders.columns.length)
        for(const [i,title] of holders.columns.entries()){
          if(code==='2330'&&title==='Chart holders')assert.equal(actual[i],null)
          else assert.equal(actual[i],expected.values[i],ref.chart+' · '+title)
        }
        assert.equal(await editor.inputValue(),program)
        holderReadouts.push({chart:ref.chart,time:expected.bar.time,csv_sha256:ref.csv_sha256,values:actual})
      }
      if(process.env.PINE_HOLDER_LEGEND_RECEIPT)writeFileSync(process.env.PINE_HOLDER_LEGEND_RECEIPT,JSON.stringify({
        ...await renderedPineBuild(page),fixture:holderFixture,fixture_sha256:createHash('sha256').update(holderBytes).digest('hex'),
        source_sha256:holders.source.sha256,through:holders.through,cases:holderReadouts
      },null,2)+'\n')
      const capitalFixture='pine-tv-taiwan-profile-capital-20261129.json', capitalBytes=load(capitalFixture)
      const capital=JSON.parse(capitalBytes), capitalStudy=capital.sources.direct
      const current=JSON.parse(gunzipSync(checked(capital.after.file,capital.after.sha256)))
      assert.equal(current.through,holders.through)
      for(const stock of current.instruments)stocks.set(stock.symbol,stock)
      const direct=checked(capitalStudy.file,capitalStudy.sha256).toString('utf8'), capitalReadouts=[]
      const formatShares=new Intl.NumberFormat('en-US',{maximumFractionDigits:8,useGrouping:false})
      for(const ref of capital.captures.filter(c=>c.source==='direct'&&!c.repeatOf)){
        const code=ref.symbol.split(':').at(-1), stock=stocks.get(code), cols=capital.titles.direct
        const csv=gunzipSync(checked(ref.file,ref.packed_sha256))
        assert.equal(createHash('sha256').update(csv).digest('hex'),ref.csv_sha256)
        const native=parseChartExport(csv,cols,{includeVolume:false,allowExtra:true,studyBlock:true}).at(-1)
        await page.goto(base+'/?symbol='+code+'&mode=daily&date_mode=fixed&date='+capital.through)
        await page.getByRole('button',{name:'進階分析',exact:true}).click()
        await editor.fill(direct)
        await dialog.getByRole('button',{name:'套用到圖表'}).click()
        const labels=dialog.locator('.pine-canvas').getByText('TW directly reported share counts v6',{exact:true})
          .locator('xpath=../..').locator('span[dir="ltr"]')
        await labels.nth(cols.length-1).waitFor({state:'attached'})
        const actual=(await labels.allTextContents()).map(s=>s.trim()==='∅'?null:Number(s.replaceAll(',','').replace('−','-')))
        const expected=native.values.map(n=>n===null?null:Number(formatShares.format(n)))
        // The chart displays na for unresolved issuer inputs. Keep the native
        // numeric values alongside them to distinguish these gaps from ETF na.
        const available=expected.map((v,i)=>{
          if(i>=4&&i<=7&&stock.pine_shares_outstanding_total===undefined)return null
          if(cols[i]==='QS float'&&stock.pine_shares_outstanding_float===undefined)return null
          if(cols[i]==='QS holders'&&stock.pine_shareholders===undefined)return null
          return v
        })
        assert.deepEqual(actual,available,ref.symbol)
        assert.equal(await editor.inputValue(),direct)
        capitalReadouts.push({id:ref.id,symbol:ref.symbol,time:native.bar.time,csv_sha256:ref.csv_sha256,values:actual,native:expected})
      }
      if(process.env.PINE_PROFILE_CAPITAL_RECEIPT)writeFileSync(process.env.PINE_PROFILE_CAPITAL_RECEIPT,JSON.stringify({
        ...await renderedPineBuild(page),fixture:capitalFixture,fixture_sha256:createHash('sha256').update(capitalBytes).digest('hex'),
        source_sha256:capitalStudy.sha256,through:capital.through,cases:capitalReadouts
      },null,2)+'\n')
      return
    }
    for(const ref of [...fixture.captures,fixture.readout]){
      const source=checked(ref.program,ref.source_sha256).toString('utf8')
      await editor.fill(source)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      if(ref!==fixture.readout){
        const active=dialog.locator('.pine-studies div').filter({hasText:'TW stochastic KD '+ref.version})
        await active.getByRole('button',{name:'調整參數'}).click()
        const settings=page.locator('.vela-ind-dialog'),period=settings.locator('input:visible').first()
        assert.equal(await period.inputValue(),String(fixture.previousInputs.Period))
        await period.fill(String(fixture.inputs.Period))
        await period.press('Tab')
        await settings.getByRole('button',{name:'確定',exact:true}).click()
      }
      // Locate this readout by a unique value after the redraw. Sibling
      // spans on the same legend row preserve the Pine source plot order.
      const unique=ref===fixture.readout?ref.legend.at(-1):ref.legend[1]
      const rendered=dialog.locator('.pine-canvas span[dir="ltr"]').filter({hasText:new RegExp('^'+unique.replaceAll('.','\\.')+'$')}).first()
      await rendered.waitFor()
      const strings=await rendered.locator('xpath=../..').locator('span[dir="ltr"]').allTextContents()
      assert.deepEqual(strings,ref.legend,ref.program)
      assert.equal(await editor.inputValue(),source)
      const title=ref===fixture.readout?'TW numeric precision':'TW stochastic KD '+ref.version
      await dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+title,exact:true}).click()
    }
    console.log('TWSE_DLY:2330, 2026-11-26: 21 native legend strings matched after applying the original v1/v6 scripts and the Period input change.')
    const volumes=JSON.parse(load('pine-tv-taiwan-volume-format-20261127.json'))
    assert.equal(volumes.cutoff,fixture.cutoff)
    const volumeResults=[]
    for(const ref of volumes.captures){
      const source=checked(ref.program,ref.source_sha256).toString('utf8')
      await editor.fill(source)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const legend=dialog.locator('.pine-canvas').getByText(ref.title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      await legend.nth(ref.legend.length-1).waitFor({state:'attached'})
      const actual=await legend.allTextContents()
      // Live captures may also contain constants and values explicitly frozen at the cutoff.
      const from=ref.fixedLegendStart
      assert.equal(from===0,ref.legendBarTime===kd.clock.capture.last)
      volumeResults.push({program:ref.program,from,actual,expected:ref.legend})
      assert.equal(await editor.inputValue(),source)
      await dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+ref.title,exact:true}).click()
    }
    let build
    if(process.env.PINE_VOLUME_LEGEND_RECEIPT || process.env.PINE_LIBRARY_LEGEND_RECEIPT){
      build=await renderedPineBuild(page)
    }
    if(process.env.PINE_VOLUME_LEGEND_RECEIPT){
      writeFileSync(process.env.PINE_VOLUME_LEGEND_RECEIPT,JSON.stringify({...build,fixture_sha256:createHash('sha256').update(load('pine-tv-taiwan-volume-format-20261127.json')).digest('hex'),
        cutoff:fixture.cutoff,cases:volumeResults},null,2)+'\n')
    }
    for(const {program,from,actual,expected} of volumeResults)
      assert.deepEqual(actual.slice(from),expected.slice(from),program)
    console.log('TW stock legends: '+volumeResults.length+' volume-format scripts matched the TradingView readouts.')
    const math=JSON.parse(load('pine-tv-taiwan-price-math-20261127.json'))
    assert.equal(math.siteCutoff,fixture.cutoff)
    for(const ref of math.captures){
      const source=checked(ref.program,ref.source_sha256).toString('utf8')
      const csv=gunzipSync(checked(ref.file,ref.packed_sha256))
      assert.equal(createHash('sha256').update(csv).digest('hex'),ref.csv_sha256)
      const cutoff=Date.parse(math.siteCutoff+'T23:59:59.999+08:00')
      const row=csv.toString('utf8').trimEnd().split(/\r?\n/).slice(1).map(l=>l.split(',')).findLast(fields=>Number(fields[0])*1000<=cutoff)
      const expected=row.slice(7).map(Number)
      assert.ok(row.slice(7).every(cell=>cell!==''))
      const title='TW price math v'+ref.version
      await editor.fill(source)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const active=dialog.locator('.pine-studies').getByText(title,{exact:true})
      await active.waitFor()
      // Only this indicator prints the negative three-way minimum on the chart.
      const value=expected[ref.columns.indexOf('Three minimum')-2]
      const pattern='^'+String(value).replace('-','[−-]').replace('.','\\.')+'0*$'
      const anchor=dialog.locator('.pine-canvas span[dir="ltr"]').filter({hasText:new RegExp(pattern)}).first()
      await anchor.waitFor()
      const values=await anchor.locator('xpath=../..').locator('span[dir="ltr"]').allTextContents()
      assert.deepEqual(values.map(s=>Number(s.replaceAll(',','').replace('−','-'))),expected,title)
      assert.equal(await editor.inputValue(),source)
      const invalid=math.diagnostics.find(d=>d.version===ref.version)
      if(invalid){
        await editor.fill(checked(invalid.program,invalid.source_sha256).toString('utf8'))
        await dialog.getByRole('button',{name:'套用到圖表'}).click()
        await dialog.getByRole('alert').filter({hasText:invalid.message.replace(/^Error: /,'')}).waitFor()
        assert.ok(await active.isVisible())
      }
      await dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+title,exact:true}).click()
    }
    console.log('TWSE_DLY:2330, 2026-11-26: all 90 price-math legend values and the three legacy arity diagnostics matched.')
    const orders=JSON.parse(load('pine-tv-taiwan-mixed-oca-20261127.json'))
    assert.equal(orders.cutoff,fixture.cutoff)
    for(const ref of orders.captures){
      const source=checked(ref.program,ref.source_sha256).toString('utf8')
      const csv=gunzipSync(checked(ref.trades.file,ref.trades.packed_sha256))
      assert.equal(createHash('sha256').update(csv).digest('hex'),ref.trades.csv_sha256)
      const expected=parseTrades(csv,'day'), title='TW mixed OCA v'+ref.version
      await editor.fill(source)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const trades=dialog.getByRole('region',{name:title+'交易明細'}).locator('tbody tr')
      await trades.first().waitFor()
      assert.equal(await trades.count(),expected.length,title)
      for(const [i,trade] of expected.entries()){
        const [side,entry,price,exit,exitPrice,qty,pnl]=await trades.nth(i).locator('td').allTextContents()
        const date=text=>text.slice(0,10).replaceAll('/','-')
        assert.deepEqual([side,date(entry),Number(price),date(exit),Number(exitPrice),Number(qty),Number(pnl.replaceAll(',',''))],
          [trade.side==='long'?'多':'空',trade.entryDate,trade.entryPrice,trade.exitDate,trade.exitPrice,trade.qty,trade.pnl],title)
      }
      assert.equal(await editor.inputValue(),source)
      await dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+title,exact:true}).click()
    }
    console.log('TWSE_DLY:2330: all 30 closed trades matched the original v1-v6 mixed OCA CSV exports in the stock page.')
    const trix=JSON.parse(load('pine-tv-taiwan-trix-20261127.json'))
    assert.equal(trix.cutoff,analysisDate)
    const closeDay=Date.parse(analysisDate+'T09:00:00+08:00')/1000
    for(const ref of trix.captures){
      const source=checked(ref.program,ref.source_sha256).toString('utf8')
      const csv=gunzipSync(checked(ref.file,ref.packed_sha256))
      assert.equal(createHash('sha256').update(csv).digest('hex'),ref.csv_sha256)
      const [header,...bars]=csv.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
      const bar=bars.find(cells=>Number(cells[0])===closeDay)
      assert.ok(bar,ref.program)
      const expected=ref.columns.map(name=>{
        const value=bar[header.indexOf(name)]
        assert.ok(value && Number.isFinite(Number(value)),name)
        return Number(Number(value).toFixed(10))
      })
      const title='Taiwan triple EMA '+ref.version
      await editor.fill(source)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const legend=dialog.locator('.pine-canvas').getByText(title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      await legend.nth(expected.length-1).waitFor({state:'attached'})
      const actual=(await legend.allTextContents()).map(s=>Number(s.replaceAll(',','').replace('−','-')))
      assert.deepEqual(actual,expected,title)
      assert.equal(await editor.inputValue(),source)
      const invalid=trix.diagnostics.find(d=>d.version===ref.version)
      await editor.fill(checked(invalid.program,invalid.source_sha256).toString('utf8'))
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      await dialog.getByRole('alert').filter({hasText:invalid.message}).waitFor()
      const remove=dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+title,exact:true})
      assert.ok(await remove.isVisible())
      await remove.click()
    }
    console.log('TWSE_DLY:2330: six original TRIX indicators matched all 36 chart readings and six undeclared-function diagnostics.')
    const plotStyles=JSON.parse(load('pine-tv-taiwan-plot-styles-20261127.json'))
    assert.equal(plotStyles.cutoff,analysisDate)
    assert.equal(candlePaths.cutoff,analysisDate)
    for(const ref of plotStyles.captures)await verifyPlot(ref,false)
    for(const ref of candlePaths.captures)await verifyPlot(ref,true)
    console.log('TWSE_DLY:2330: all 84 plot-style and candle-path legend values matched the native chart exports.')
    const weekly=JSON.parse(load('pine-tv-taiwan-twenty-week-20261127.json'))
    // This Friday's weekly bar has closed in both the chart export and the site feed.
    analysisDate='2026-11-20'
    await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+analysisDate)
    await page.getByRole('button',{name:'進階分析',exact:true}).click()
    const sessionOpen=Date.parse(analysisDate+'T09:00:00+08:00')/1000
    for (const ref of weekly.captures) {
      const source=checked(ref.program,ref.source_sha256).toString('utf8')
      const csv=gunzipSync(checked(ref.file,ref.packed_sha256))
      assert.equal(createHash('sha256').update(csv).digest('hex'),ref.csv_sha256)
      const rows=csv.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
      const day=rows.find(row=>Number(row[0])===sessionOpen)
      assert.ok(day)
      const expected=ref.columns.map(name=>{
        const field=day[rows[0].indexOf(name)]
        assert.ok(field && Number.isFinite(Number(field)),name)
        return Number(field)
      })
      const title='TW 2330 weekly averages v'+ref.version
      await editor.fill(source)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const legend=dialog.locator('.pine-canvas').getByText(title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      await legend.nth(expected.length-1).waitFor({state:'attached'})
      const actual=(await legend.allTextContents()).map(s=>Number(s.replaceAll(',','')))
      assert.deepEqual(actual,expected,title)
      assert.equal(await editor.inputValue(),source)
      await dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+title,exact:true}).click()
    }
    console.log('TWSE:2330, 2026-11-20: all 42 native weekly-average plot values matched in the stock page.')
    const zigzag = JSON.parse(load('pine-tv-taiwan-zigzag-20261125.json'))
    const originalLibrary = checked(zigzag.library.file, zigzag.library.sha256).toString('utf8')
    for (const version of [5, 6]) {
      const ref = zigzag.captures.find(capture => capture.id === 'v' + version + '-trend-1D')
      assert.ok(ref, 'Missing native ZigZag capture for v' + version)
      const program = zigzag.sources[ref.id]
      const source = checked(program.file, program.sha256).toString('utf8')
      const csv = gunzipSync(load(ref.file))
      assert.equal(createHash('sha256').update(csv).digest('hex'), ref.csv_sha256)
      const native = parseChartExport(csv, ref.plots, {allowExtra: true})
      const tradingDate = timestamp => new Date(timestamp).toISOString().slice(0, 10)
      const activeRows = native.filter(({bar}) => bar.time >= ref.first && bar.time <= sessionOpen * 1000)
      const siteDates = [...prices.keys()].filter(date => date >= tradingDate(ref.first) && date <= analysisDate).sort()
      assert.deepEqual(activeRows.map(({bar}) => tradingDate(bar.time)), siteDates)
      for (const {bar} of activeRows) {
        const price = prices.get(tradingDate(bar.time))
        for (const field of ['open', 'high', 'low', 'close']) assert.equal(price[field], bar[field], ref.id + ' ' + field)
        assert.equal(price.non_block_volume, bar.volume, ref.id + ' volume')
      }
      const day = native.find(row => row.bar.time === sessionOpen * 1000)
      assert.ok(day && day.values.every(Number.isFinite), ref.id)
      await editor.fill(source)
      const [response] = await Promise.all([
        page.waitForResponse(res => new URL(res.url()).pathname === '/api/v1/pine-libraries/TradingView/ZigZag/9'),
        dialog.getByRole('button', {name: '套用到圖表'}).click(),
      ])
      assert.equal(response.status(), 200)
      assert.equal((await response.json()).source, originalLibrary)
      const legend = dialog.locator('.pine-canvas').getByText(program.title, {exact: true})
        .locator('xpath=../..').locator('span[dir="ltr"]')
      await legend.nth(day.values.length - 1).waitFor({state: 'attached'})
      const actual = (await legend.allTextContents()).map(s => Number(s.replaceAll(',', '').replace('−', '-')))
      assert.deepEqual(actual, day.values, program.title)
      assert.equal(await editor.inputValue(), source)
      console.log(program.title + ': ' + activeRows.length + ' matching daily OHLCV bars, ' + actual.length + ' matching chart readings on ' + analysisDate)
      await dialog.locator('.pine-studies').getByRole('button', {name: '移除 ' + program.title, exact: true}).click()
    }
    const rv3 = JSON.parse(load('pine-tv-taiwan-relative-v3-20261127.json'))
    const ta14 = JSON.parse(load('pine-tv-taiwan-ta14-readout-20261127.json'))
    const readouts = []
    const libraryCases = [ta14, ...rv3.captures.filter(c => c.timeframe === '1D').map(c => ({
      ...c, titles: rv3.titles, title: 'TW RelativeValue 3 ' + c.program, source_sha256: rv3.programs[c.program].sha256,
      program: rv3.programs[c.program].file,
    }))]
    const dateAt = time => new Date(time).toISOString().slice(0, 10)
    const versions = new Map([['ta/14', rv3.publicTa.sha256],
      ['RelativeValue/3', createHash('sha256').update(readFileSync(resolve(__dirname,
        '../../../internal/httpapi/pine_libraries/RelativeValue-3-compat.pine'))).digest('hex')]])
    const calendar = JSON.parse(checked('pine-site-calendar-multiples-20261124.json',
      '2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'))
    const calendarURL = url => url.pathname === '/api/v1/pine-calendar'
    await page.route(calendarURL, route => {
      const range = new URL(route.request().url()).searchParams
      return route.fulfill({json:{items:calendar.filter(row=>row.date>=range.get('from')&&row.date<=range.get('to'))}})
    })
    historyStart = dateAt(ta14.first)
    for (const ref of libraryCases) {
      assert.equal(dateAt(ref.first), historyStart)
      await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+analysisDate)
      await page.getByRole('button',{name:'進階分析',exact:true}).click()
      const csv = gunzipSync(load(ref.file))
      assert.equal(createHash('sha256').update(csv).digest('hex'), ref.csv_sha256)
      const native = parseChartExport(csv, ref.titles, {allowExtra: true, includeVolume: false})
        .filter(row => row.values[1] !== null && row.bar.time <= sessionOpen * 1000)
      assert.deepEqual(native.map(row => dateAt(row.bar.time)),
        [...prices.keys()].filter(date => date >= historyStart && date <= analysisDate).sort())
      for (const [index, {bar, values}] of native.entries()) {
        const local = prices.get(dateAt(bar.time))
        assert.equal(values[1], index)
        assert.equal(values[2], local.non_block_volume)
        assert.equal(values[0], Date.parse(dateAt(bar.time) + 'T13:25:00+08:00'))
        for (const key of ['open','high','low','close']) assert.equal(bar[key], local[key])
      }
      const source = checked(ref.program, ref.source_sha256).toString('utf8')
      await editor.fill(source)
      const imports = ref === ta14 ? [...versions.keys()] : ['RelativeValue/3']
      const responses = await Promise.all([...imports.map(name => page.waitForResponse(response =>
        new URL(response.url()).pathname === '/api/v1/pine-libraries/TradingView/' + name)),
        dialog.getByRole('button',{name:'套用到圖表'}).click()])
      for (const [i, name] of imports.entries()) {
        assert.equal(responses[i].status(), 200)
        assert.equal(createHash('sha256').update((await responses[i].json()).source).digest('hex'), versions.get(name))
      }
      const legend = dialog.locator('.pine-canvas').getByText(ref.title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      try {
        await legend.nth(ref.titles.length-1).waitFor({state:'attached'})
      } catch (error) {
        const notice = await dialog.getByRole('alert').allTextContents()
        const canvas = await dialog.locator('.pine-canvas').innerText()
        assert.fail(ref.title + ': ' + JSON.stringify({notice, canvas:canvas.slice(0,1500)}) + ' ' + error.message)
      }
      const rendered = await legend.allTextContents(), expected = native.at(-1).values
      assert.equal(rendered.length, expected.length)
      for (const [i, value] of expected.entries()) {
        const cell = rendered[i].trim().replaceAll(',','').replace('−','-')
        if (value === null) assert.equal(cell, '∅', ref.titles[i])
        else {
          assert.ok(cell && Math.abs(Number(cell) - value) <= Math.max(ref === ta14 ? 5.01e-9 : 5.01e-13,
            2 * Number.EPSILON * Math.abs(value)), ref.titles[i] + ': ' + cell + ' vs ' + value)
        }
      }
      assert.equal(await editor.inputValue(), source)
      readouts.push({source_sha256:ref.source_sha256,csv_sha256:ref.csv_sha256,cutoff:analysisDate,
        matchingBars:native.length,imports,expected,rendered})
      console.log(ref.title + ': ' + native.length + ' matching site OHLCV bars, ' + rendered.length + ' matching legend values')
    }
    const formatting = JSON.parse(load('pine-tv-taiwan-legend-na-20261127.json'))
    analysisDate = '2026-11-26'
    historyStart = '2026-11-23'
    await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+analysisDate)
    await page.getByRole('button',{name:'進階分析',exact:true}).click()
    for (const ref of formatting.captures) {
      const source = checked(ref.program, ref.source_sha256).toString('utf8')
      const csv = gunzipSync(checked(ref.file, ref.packed_sha256))
      assert.equal(createHash('sha256').update(csv).digest('hex'), ref.csv_sha256)
      const native = parseChartExport(csv, ref.titles, {allowExtra:true,includeVolume:false})
      const prefix = native.filter(({bar})=>dateAt(bar.time)>=historyStart&&dateAt(bar.time)<=analysisDate)
      assert.equal(prefix.length, 4)
      for (const {bar} of prefix) {
        const local = prices.get(dateAt(bar.time))
        for (const key of ['open','high','low','close']) assert.equal(local[key], bar[key])
      }
      const day = prefix.at(-1), last = native.at(-1)
      // The fixed-price example has one fewer missing price on the fourth bar.
      // Both zero-format studies are constant across all four site dates.
      const expected = ref.legend.map((text, i) => day.values[i] === last.values[i] ? text :
        day.values[i] === null ? '∅' : day.values[i].toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2}))
      await editor.fill(source)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const legend = dialog.locator('.pine-canvas').getByText(ref.title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      await legend.nth(expected.length-1).waitFor({state:'attached'})
      const rendered = await legend.allTextContents()
      assert.deepEqual(rendered, expected, ref.title)
      readouts.push({source_sha256:ref.source_sha256,csv_sha256:ref.csv_sha256,cutoff:analysisDate,
        matchingBars:prefix.length,expected,rendered})
      await dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+ref.title,exact:true}).click()
    }
    console.log('All 35 missing-value, zero-precision and percent legend strings matched on the stock page.')
    if(process.env.PINE_LIBRARY_LEGEND_RECEIPT)
      writeFileSync(process.env.PINE_LIBRARY_LEGEND_RECEIPT,JSON.stringify({...build,cases:readouts},null,2)+'\n')
    const periods = JSON.parse(load('pine-tv-taiwan-timeframe-arguments-20261127.json'))
    for (const ref of periods.captures) {
      const source=checked(ref.program,ref.source_sha256).toString('utf8')
      const csv=gunzipSync(checked(ref.file,ref.packed_sha256))
      assert.equal(createHash('sha256').update(csv).digest('hex'),ref.csv_sha256)
      const rows=parseChartExport(csv,ref.columns,{allowExtra:true,includeVolume:false})
        .filter(r=>r.values.at(-1)!==null&&dateAt(r.bar.time)<=analysisDate)
      historyStart=dateAt(rows[0].bar.time)
      assert.equal(rows.length,11)
      assert.deepEqual(rows.map(r=>dateAt(r.bar.time)),[...prices.keys()].filter(d=>d>=historyStart&&d<=analysisDate).sort())
      for(const {bar,values} of rows){
        const price=prices.get(dateAt(bar.time))
        for(const key of ['open','high','low','close'])assert.equal(bar[key],price[key])
        assert.equal(values.at(-1),price.non_block_volume)
      }
      await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+analysisDate)
      await page.getByRole('button',{name:'進階分析',exact:true}).click()
      await editor.fill(source)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const title=source.match(/^indicator\("([^"]+)"/m)[1]
      const legend=dialog.locator('.pine-canvas').getByText(title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      await legend.nth(ref.columns.length-1).waitFor({state:'attached'})
      const actual=(await legend.allTextContents()).map(s=>s.trim()==='∅'?null:Number(s.replaceAll(',','').replace('−','-')))
      assert.deepEqual(actual,rows.at(-1).values,title)
      assert.equal(await editor.inputValue(),source)
    }
    console.log('TWSE:2330, 2026-11-26: all 36 timeframe argument readings matched on the stock page.')
    historyStart = ''
    const chartTypes=JSON.parse(load('pine-tv-taiwan-chart-types-20261127.json'))
    const transitions=JSON.parse(load('pine-tv-taiwan-calendar-transitions-20261127.json'))
    const dailyReadouts=chartTypes.captures.filter(c=>c.chartStyle==='standard'&&c.timeframe==='1D').map(ref=>{
      const program=(ref.kind==='direct'?chartTypes.directPrograms:chartTypes.programs)[ref.version]
      return {...ref,program:program.file,source_sha256:program.sha256,date:chartTypes.cutoff}
    })
    for(const ref of transitions.captures)dailyReadouts.push({...ref,columns:['Plot',...ref.columns],
      date:ref.chartBars===300?'2026-01-02':transitions.cutoff})
    const legacyDeltas=JSON.parse(load('pine-tv-taiwan-legacy-calendar-deltas-20261127.json'))
    for(const date of ['2025-11-28','2026-01-02'])
      for(const ref of legacyDeltas.captures)dailyReadouts.push({...ref,date})
    const declaredMain=JSON.parse(load('pine-tv-taiwan-declared-main-period-20261127.json'))
    for(const date of ['2026-11-18','2026-11-20'])
      for(const ref of declaredMain.captures)dailyReadouts.push({...ref,date})
    let displayedDate
    for(const ref of dailyReadouts){
      if(displayedDate!==ref.date){
        displayedDate=analysisDate=ref.date
        await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+analysisDate)
        await page.getByRole('button',{name:'進階分析',exact:true}).click()
      }
      const source=checked(ref.program,ref.source_sha256).toString('utf8')
      const csv=gunzipSync(checked(ref.file,ref.packed_sha256))
      assert.equal(createHash('sha256').update(csv).digest('hex'),ref.csv_sha256)
      const day=parseChartExport(csv,ref.columns,{includeVolume:false}).find(r=>dateAt(r.bar.time)===analysisDate)
      const local=prices.get(analysisDate)
      for(const key of ['open','high','low','close'])assert.equal(day.bar[key],local[key])
      if(ref.columns.at(-1)==='Weekly shares'){
        if(day.values.at(-1)!==null){
          const start=Number(day.values.at(-2))*1000
          const last=Number(day.values.at(-3))*1000
          const week=[...prices].filter(([d])=>d>=dateAt(start)&&d<=dateAt(last))
          assert.equal(day.values.at(-1),week.reduce((sum,[,price])=>sum+price.non_block_volume,0))
        }
      }else assert.equal(day.values.at(-1),local.non_block_volume)
      const expected=day.values.slice(1),title=source.match(/^(?:study|indicator)\("([^"]+)"/m)[1]
      await editor.fill(source)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const legend=dialog.locator('.pine-canvas').getByText(title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      await legend.nth(expected.length-1).waitFor({state:'attached'})
      assert.deepEqual((await legend.allTextContents()).map(s=>s.trim()==='∅'?null:Number(s.replaceAll(',','').replace('−','-'))),expected,title)
      assert.equal(await editor.inputValue(),source)
      await dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+title,exact:true}).click()
    }
    console.log('TWSE:2330, 2026-11-26: all 40 chart type and requested price readings matched on the stock page.')
    console.log('TWSE:2330, 2026-01-02 and 2026-11-26: all 36 calendar transition readings matched on the stock page.')
    console.log('TWSE:2330, 2025-11-28 and 2026-01-02: all 80 legacy calendar readings and missing values matched on the stock page.')
    for(const ref of declaredMain.diagnostics){
      const source=checked(ref.program,ref.source_sha256).toString('utf8')
      await editor.fill(source)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      await dialog.getByRole('alert').filter({hasText:'第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message}).waitFor()
      assert.equal(await editor.inputValue(),source)
    }
    console.log('TWSE:2330, 2026-11-18 and 2026-11-20: all 32 declared-weekly context readings and five version diagnostics matched on the stock page.')
    analysisDate=chartTypes.cutoff
    await page.unroute(calendarURL)
    const issuers=JSON.parse(load('pine-tv-taiwan-issuer-profiles-20261127.json'))
    const snapshot=JSON.parse(checked(issuers.site.file,issuers.site.sha256))
    const listings=new Map(snapshot.instruments.map(row=>[row.symbol,row]))
    const legacy=JSON.parse(load('pine-tv-taiwan-symbols-20261124.json'))
    const legacyChart=legacy.captures.find(c=>c.id==='symbols-2330-1D-v4')
    const program=legacy.sources[legacyChart.program]
    const original=load(program.file).toString('utf8')
    assert.equal(createHash('sha256').update(original.replaceAll('\r\n','\n').trimEnd()).digest('hex'),program.sha256)
    const csv=gunzipSync(load(legacyChart.file))
    assert.equal(createHash('sha256').update(csv).digest('hex'),legacyChart.csv_sha256)
    const [header,...lines]=csv.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
    analysisDate=legacy.cutoff
    const last=lines.find(cells=>Number(cells[0])*1000===Date.parse(analysisDate+'T09:00:00+08:00'))
    await page.route(url=>/^\/api\/v1\/(instruments|prices)\/(2330|0050|6488)$/.test(url.pathname),route=>{
      const url=new URL(route.request().url()),[kind,code]=url.pathname.split('/').slice(-2)
      const {bars,...instrument}=listings.get(code)
      if(kind==='instruments')return route.fulfill({json:instrument})
      if(url.searchParams.get('volume_basis')!=='twse_non_block')return route.fallback()
      assert.equal(url.searchParams.get('end'),analysisDate)
      return route.fulfill({json:{items:bars.filter(row=>row.date<=analysisDate)}})
    })
    await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+analysisDate)
    await page.getByRole('button',{name:'進階分析',exact:true}).click()
    await editor.fill(original)
    await dialog.getByRole('button',{name:'套用到圖表'}).click()
    const issuerTitle='Pine Taiwan Legacy Info 4'
    const values=dialog.locator('.pine-canvas').getByText(issuerTitle,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
    await values.nth(program.columns.length-1).waitFor({state:'attached'})
    const rendered=await values.allTextContents()
    for(const name of ['SM4_a_description','SM4_b_description','SM4_c_description']){
      assert.equal(last[header.indexOf(name)],'1')
      assert.equal(Number(rendered[program.columns.indexOf(name)]),Number(last[header.indexOf(name)]),name)
    }
    assert.equal(await editor.inputValue(),original)
    console.log('TWSE:2330, 2026-11-24: three native v4 issuer descriptions matched on the stock page.')
    const nested=JSON.parse(load('pine-tv-taiwan-nested-ticker-20261127.json'))
    const nestedCode=checked(nested.source.program,nested.source.source_sha256).toString('utf8')
    const closing=JSON.parse(checked('pine-site-taiwan-nested-ticker-20261127-close.json',
      'a6f0c8bf86c19dd85756f5d9625a006421e082639bc4e9aa712278394dc425ad'))
    for(const stock of closing.instruments){
      assert.equal(stock.bars.length,1)
      assert.equal(stock.bars[0].non_block_volume,null)
      listings.get(stock.symbol).bars.push(stock.bars[0])
    }
    for(const ref of nested.captures){
      const code=ref.symbol.split(':')[1]
      const native=gunzipSync(checked(ref.file,ref.packed_sha256))
      assert.equal(createHash('sha256').update(native).digest('hex'),ref.csv_sha256)
      const rows=parseChartExport(native,ref.columns,{includeVolume:false})
      for(const date of ['2026-11-24',nested.cutoff,closing.through]){
        analysisDate=date
        await page.goto(base+'/?symbol='+code+'&mode=daily&date_mode=fixed&date='+date)
        await page.getByRole('button',{name:'進階分析',exact:true}).click()
        await editor.fill(nestedCode)
        await dialog.getByRole('button',{name:'套用到圖表'}).click()
        const title='TW nested chart ticker'
        const legend=dialog.locator('.pine-canvas').getByText(title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
        const nativeRow=rows.find(r=>dateAt(r.bar.time)===date).values
        const expected=ref.columns.slice(1).map((name,k)=>
          date===closing.through&&name.endsWith(' shares')?null:nativeRow[k+1])
        await legend.nth(expected.length-1).waitFor({state:'attached'})
        assert.deepEqual((await legend.allTextContents()).map(s=>s.trim()==='∅'?null:Number(s.replaceAll(',',''))),expected,ref.symbol+' '+date)
        assert.equal(await editor.inputValue(),nestedCode)
        await dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+title,exact:true}).click()
      }
    }
    for(const ref of nested.diagnostics){
      const source=checked(ref.program,ref.source_sha256).toString('utf8')
      await editor.fill(source)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      await dialog.getByRole('alert').filter({hasText:'第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message}).waitFor()
      assert.equal(await editor.inputValue(),source)
    }
    console.log('TWSE:2330 and TPEX:6488: 80 native nested ticker readings, four missing site volume readings and five version diagnostics matched on the stock pages.')
    const exchange=JSON.parse(load('pine-tv-taiwan-exchange-volume-20261127.json'))
    const day=JSON.parse(gunzipSync(checked(exchange.site.file,exchange.site.sha256)))
    const stocks=new Map(day.instruments.map(stock=>[stock.symbol,stock]))
    await page.route(url=>/^\/api\/v1\/(instruments|prices|pine-adjustments)\//.test(url.pathname),route=>{
      const url=new URL(route.request().url()),[kind,raw]=url.pathname.split('/').slice(-2)
      const code=decodeURIComponent(raw).split(':').at(-1),stock=stocks.get(code)
      if(!stock)return route.fallback()
      const {bars,adjustments,...instrument}=stock
      if(kind==='instruments')return route.fulfill({json:instrument})
      if(kind==='pine-adjustments'){
        assert.equal(url.searchParams.get('mode'),'default')
        return route.fulfill({status:adjustments.status,json:adjustments.response})
      }
      if(url.searchParams.get('volume_basis')!=='twse_non_block')return route.fallback()
      assert.equal(url.searchParams.get('end'),exchange.through)
      return route.fulfill({json:{items:bars}})
    })
    analysisDate=exchange.through
    for(const [i,ref] of exchange.captures.entries()){
      const code=ref.chart.split(':')[1],program=checked(ref.source.file,ref.source.sha256).toString('utf8')
      const columns=i<2?nested.captures[i].columns.slice(1):exchange.symbols.flatMap(s=>
        ['start','end','open','high','low','close','shares'].map(k=>s.split(':')[1]+' '+k))
      const csv=gunzipSync(checked(ref.file,ref.sha256))
      const expected=parseChartExport(csv,columns,{includeVolume:false,allowExtra:true}).at(-1).values
      const title=i<2?'TW nested chart ticker':'TW exchange volume and prices'
      await page.goto(base+'/?symbol='+code+'&mode=daily&date_mode=fixed&date='+analysisDate)
      await page.getByRole('button',{name:'進階分析',exact:true}).click()
      await editor.fill(program)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const legend=dialog.locator('.pine-canvas').getByText(title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      await legend.nth(expected.length-1).waitFor({state:'attached'})
      assert.deepEqual((await legend.allTextContents()).map(s=>Number(s.replaceAll(',',''))),expected,title+' '+code)
      assert.equal(await editor.inputValue(),program)
      await dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+title,exact:true}).click()
    }
    console.log('TWSE and TPEx closing day: all 84 native readouts matched on the stock pages.')
    const split=exchange.splits,originalSplit=checked(split.source.file,split.source.sha256).toString('utf8')
    const splitSite=JSON.parse(gunzipSync(checked(split.site.file,split.site.sha256)))
    await page.route(url=>decodeURIComponent(url.pathname)==='/api/v1/pine-data/'+splitSite.ticker,route=>{
      const q=new URL(route.request().url()).searchParams
      assert.equal(q.get('end'),analysisDate)
      assert.equal(q.get('function'),'splits')
      return route.fulfill({json:splitSite.events[q.get('field')]})
    })
    await editor.fill(originalSplit)
    await dialog.getByRole('button',{name:'套用到圖表'}).click()
    const splitLegend=dialog.locator('.pine-canvas').getByText('TW 5274 split fields',{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
    const finalSplit=parseChartExport(gunzipSync(checked(split.file,split.sha256)),split.columns,{includeVolume:false,allowExtra:true}).at(-1)
    await splitLegend.nth(split.columns.length-1).waitFor({state:'attached'})
    assert.deepEqual((await splitLegend.allTextContents()).map(s=>s.trim()==='∅'?null:Number(s.replaceAll(',',''))),finalSplit.values)
    assert.equal(await editor.inputValue(),originalSplit)
    console.log('ASPEED split fields: both missing values, 11:10 and the last event time matched the chart export.')
    const arrows=JSON.parse(load('pine-tv-taiwan-price-arrows-20261127.json'))
    await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+arrows.through)
    await page.getByRole('button',{name:'進階分析',exact:true}).click()
    for(const ref of arrows.captures){
      const source=checked(ref.source.file,ref.source.sha256).toString('utf8')
      const rows=parseChartExport(gunzipSync(checked(ref.file,ref.sha256)),arrows.columns,{includeVolume:false,allowExtra:true})
      const title='TW price arrows v'+ref.version
      await editor.fill(source)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const legend=dialog.locator('.pine-canvas').getByText(title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      await legend.nth(2).waitFor({state:'attached'})
      const chartNumber=s=>Number(s.replaceAll(',','').replace('−','-'))
      const values=(await legend.allTextContents()).map(chartNumber)
      // The chart CSV indexes offset series by destination bar. Only the two
      // unshifted readings share the last bar on both the CSV and chart legend.
      assert.deepEqual([values[0],values[2]],[rows.at(-1).values[0],rows.at(-1).values[2]],title)
      if(ref.version===arrows.closingLegend.version){
        assert.equal(arrows.closingLegend.date,analysisDate)
        assert.deepEqual(values,arrows.closingLegend.displayed.map(chartNumber),title+' closing legend')
      }
      assert.equal(await editor.inputValue(),source)
      await dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+title,exact:true}).click()
    }
    console.log('TWSE:2330: all six original arrow programs, 12 unshifted values and the native v6 closing legend matched on the stock page.')
    const filings=JSON.parse(load('pine-tv-tsmc-filing-shares-20261127.json'))
    const api=JSON.parse(checked(filings.api.file,filings.api.sha256))
    assert.equal(analysisDate,api.cutoff)
    const requested=new Set()
    await page.route(url=>/^\/api\/v1\/pine-data\/(?:TWSE|TWSE_DLY):2330$/.test(decodeURIComponent(url.pathname)) &&
      url.searchParams.get('function')==='financial',route=>{
      const q=new URL(route.request().url()).searchParams
      assert.equal(q.get('end'),api.cutoff)
      const dataset=api.series.find(row=>row.field===q.get('field')&&row.period===q.get('period'))
      assert.ok(dataset,q.toString())
      requested.add(dataset.field+'/'+dataset.period)
      return route.fulfill({json:{unit:dataset.unit,items:dataset.items}})
    })
    for(const ref of filings.captures){
      const source=checked(ref.source.file,ref.source.sha256).toString('utf8')
      const rows=parseChartExport(gunzipSync(checked(ref.file,ref.sha256)),filings.columns,{includeVolume:false,allowExtra:true})
      const title='TW filing share bases v'+ref.version
      await editor.fill(source)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const legend=dialog.locator('.pine-canvas').getByText(title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      await legend.nth(filings.columns.length-1).waitFor({state:'attached'})
      const values=(await legend.allTextContents()).map(s=>s.trim()==='∅'?null:Number(s.replaceAll(',','')))
      assert.deepEqual(values,rows.at(-1).values,title)
      assert.equal(await editor.inputValue(),source)
      await dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+title,exact:true}).click()
    }
    assert.equal(requested.size,api.series.length)
    for(const ref of filings.diagnostics){
      const source=checked(ref.source.file,ref.source.sha256).toString('utf8')
      await editor.fill(source)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      await dialog.getByRole('alert').filter({hasText:'第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message}).waitFor()
      assert.equal(await editor.inputValue(),source)
    }
    console.log('TWSE:2330 filing share bases: all 30 native closing readings and three version diagnostics matched on the stock page.')
    const records=JSON.parse(load('pine-tv-taiwan-trade-records-20261127.json'))
    assert.equal(records.through,analysisDate)
    for(const ref of records.captures){
      const source=checked(ref.source.file,ref.source.sha256).toString('utf8')
      const titles={standard:'TW trade records v',empty:'TW empty trade notes v',trailing:'TW trailing trade notes v'}
      const title=titles[ref.kind]+ref.version
      const rows=parseChartExport(gunzipSync(checked(ref.file,ref.sha256)),records.columns,{includeVolume:false,allowExtra:true})
      const native=parseTrades(gunzipSync(checked(ref.trades.file,ref.trades.sha256)),'day',true)
      await editor.fill(source)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const ledger=dialog.getByRole('region',{name:title+'交易明細'})
      await ledger.locator('tbody tr').last().waitFor()
      const headers=await ledger.getByRole('columnheader').allTextContents()
      const entrySignal=headers.indexOf('進場訊號'),exitSignal=headers.indexOf('出場訊號')
      assert.ok(entrySignal>=0&&exitSignal>=0)
      assert.equal(await ledger.locator('tbody tr').count(),native.length)
      for(const [i,trade] of native.entries()){
        const cells=await ledger.locator('tbody tr').nth(i).locator('td').allTextContents()
        assert.deepEqual([cells[entrySignal],cells[exitSignal]],[trade.entryId,trade.open?'—':trade.exitId],title+' trade '+(i+1))
      }
      const legend=dialog.locator('.pine-canvas').getByText(title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      await legend.nth(records.columns.length-1).waitFor({state:'attached'})
      const values=(await legend.allTextContents()).map(s=>s.trim()==='∅'?null:Number(s.replaceAll(',','').replace('−','-')))
      assert.deepEqual(values,rows.at(-1).values,title)
      assert.equal(await editor.inputValue(),source)
      await dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+title,exact:true}).click()
    }
    for(const ref of records.diagnostics){
      const source=checked(ref.source.file,ref.source.sha256).toString('utf8')
      await editor.fill(source)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      await dialog.getByRole('alert').filter({hasText:'第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message}).waitFor()
      assert.equal(await editor.inputValue(),source)
    }
    console.log('TWSE:2330 trade records: native closing plots, ledger signals, and version diagnostics matched on the stock page.')
    const tradeValues=JSON.parse(load('pine-tv-taiwan-trade-values-20261128.json'))
    assert.equal(tradeValues.through,analysisDate)
    assert.equal(tradeValues.captures.length,8)
    assert.equal(tradeValues.diagnostics.length,12)
    for(const ref of tradeValues.captures){
      const source=checked(ref.source.file,ref.source.sha256).toString('utf8')
      const title='TW trade values '+ref.kind+' v'+ref.version
      const columns=ref.kind==='precision'?[...tradeValues.columns,...tradeValues.precisionColumns]:tradeValues.columns
      const chartRows=parseChartExport(gunzipSync(checked(ref.file,ref.sha256)),columns,{includeVolume:false,allowExtra:true})
      const native=tradeLedger(gunzipSync(checked(ref.trades.file,ref.trades.sha256)))
      await editor.fill(source)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const ledger=dialog.getByRole('region',{name:title+'交易明細'})
      await ledger.locator('tbody tr').last().waitFor()
      const headers=await ledger.getByRole('columnheader').allTextContents()
      const fields=['損益','手續費','最大有利變動','最大不利變動'].map(name=>headers.indexOf(name))
      assert.ok(fields.every(i=>i>=0))
      const lines=ledger.locator('tbody tr')
      assert.equal(await lines.count(),native.length)
      for(const [i,trade] of native.entries()){
        const cells=await lines.nth(i).locator('td').allTextContents()
        const amounts=fields.map(col=>Number(cells[col].replaceAll(',','')))
        assert.ok(amounts.every(Number.isFinite))
        assert.deepEqual(amounts.map(n=>n||0),
          [trade.pnl,trade.commission,trade.maxRunup,-trade.maxDrawdown].map(n=>n||0),title+' trade '+(i+1))
      }
      const legend=dialog.locator('.pine-canvas').getByText(title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      await legend.nth(columns.length-1).waitFor({state:'attached'})
      const values=(await legend.allTextContents()).map(s=>s.trim()==='∅'?null:Number(s.replaceAll(',','').replace('−','-')))
      assert.equal(values.length,columns.length)
      chartRows.at(-1).values.forEach((expected,i)=>assert.ok(sameNumericValue(values[i],expected),title+' '+columns[i]+': '+values[i]+' vs '+expected))
      assert.equal(await editor.inputValue(),source)
      await dialog.locator('.pine-studies').getByRole('button',{name:'移除 '+title,exact:true}).click()
    }
    for(const ref of tradeValues.diagnostics){
      const source=checked(ref.source.file,ref.source.sha256).toString('utf8')
      await editor.fill(source)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      await dialog.getByRole('alert').filter({hasText:'第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message}).waitFor()
      assert.equal(await editor.inputValue(),source)
    }
    console.log('TWSE:2330 trade values: closing plots, trade fees, excursions and old-version diagnostics matched in the stock workspace.')
  }finally{await context.close()}
}

async function main() {
  assert.ok(base && cookie.length, 'Run via TestPineWorkspaceBrowser')
  const installed = [process.env.PINE_BROWSER_PATH, chromium.executablePath(),
    'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p => p && existsSync(p))
  // The recorded pictures were drawn by the notebook's own graphics card; in
  // its other display mode Chrome takes the processor's, whose lines differ by
  // a hair (2027-01-01).
  const browser = await chromium.launch({ headless: true, args: ['--force_high_performance_gpu'], ...(installed && { executablePath: installed }) })
  try{
    if(['taiwan-v6-hourly-arrays','taiwan-v6-period-records'].includes(process.env.PINE_QA_SCOPE)){
      await require('./pine-taiwan-hourly-arrays.cjs').captureHourlyArrays(browser,base,cookie,renderedPineBuild,process.env.PINE_QA_SCOPE==='taiwan-v6-period-records')
      return
    }
    if(process.env.PINE_QA_SCOPE==='taiwan-v6-cross-market-fills'){
      await require('./pine-taiwan-cross-market-fills.cjs').captureCrossMarket(browser,base,cookie,renderedPineBuild)
      return
    }
    if(process.env.PINE_QA_SCOPE==='taiwan-v6-oca-fills'){
      await require('./pine-taiwan-oca-fills.cjs').captureGroupedFills(browser,base,cookie,renderedPineBuild)
      return
    }
    if(process.env.PINE_QA_SCOPE==='taiwan-v6-color-channels'){
      await require('./pine-taiwan-color-channels.cjs').captureColorChannels(browser,base,cookie,renderedPineBuild)
      return
    }
    if(process.env.PINE_QA_SCOPE==='taiwan-v6-trade-minutes'){
      await require('./pine-taiwan-trade-minutes.cjs').captureTradeMinutes(browser,base,cookie,renderedPineBuild)
      return
    }
    if(['taiwan-v6-adjusted-weeks','taiwan-v6-closed-windows'].includes(process.env.PINE_QA_SCOPE)){
      await require('./pine-taiwan-adjusted-weeks.cjs').captureWorkspace(browser,base,cookie,renderedPineBuild,
        process.env.PINE_WEEK_WORKSPACE_RECEIPT,process.env.PINE_QA_SCOPE==='taiwan-v6-closed-windows')
      return
    }
    if(process.env.PINE_QA_SCOPE==='taiwan-v6-collection-loops'){
      await require('./pine-taiwan-collection-loops.cjs').verifyLoopWorkspace(browser,base,cookie,renderedPineBuild,
        process.env.PINE_COLLECTION_LOOP_REPLAY,process.env.PINE_COLLECTION_LOOP_WORKSPACE_RECEIPT)
      return
    }
    if(process.env.PINE_QA_SCOPE==='taiwan-v6-function-history'){
      await require('./pine-taiwan-function-overloads.cjs').verifyFunctionHistoryWorkspace(browser,base,cookie,renderedPineBuild,
        process.env.PINE_FUNCTION_HISTORY_REPLAY,process.env.PINE_FUNCTION_HISTORY_WORKSPACE_RECEIPT)
      return
    }
    if(process.env.PINE_QA_SCOPE==='taiwan-v6-half-year'){
      await require('./pine-taiwan-half-year-balances.cjs').verifyFiledHalfYearWorkspace(browser,base,cookie,renderedPineBuild)
      if(process.env.PINE_FILED_SOURCE_WORKSPACE_RECEIPT)
        await require('./pine-taiwan-filed-sources.cjs').verifyFiledSourceWorkspace(browser,base,cookie,renderedPineBuild,process.env.PINE_FILED_SOURCE_WORKSPACE_RECEIPT)
      if(process.env.PINE_QUARTERLY_WORKSPACE_RECEIPT)
        await require('./pine-taiwan-quarterly-sources.cjs').verifyQuarterlyWorkspace(browser,base,cookie,renderedPineBuild,process.env.PINE_QUARTERLY_WORKSPACE_RECEIPT)
      if(process.env.PINE_QUARTERLY_PRECISION_WORKSPACE_RECEIPT)
        await require('./pine-taiwan-quarterly-precision.cjs').verifyPrecisionWorkspace(browser,base,cookie,renderedPineBuild,
          process.env.PINE_QUARTERLY_PRECISION_REPLAY,process.env.PINE_QUARTERLY_PRECISION_WORKSPACE_RECEIPT)
      return
    }
    if(process.env.PINE_QA_SCOPE==='taiwan-v6-table-indices'){
      await require('./pine-quote-workspace.cjs').verifyTableIndexWorkspace(browser,base,cookie,renderedPineBuild)
      return
    }
    if(['taiwan-v6-table-rows','taiwan-v6-table-rows-before'].includes(process.env.PINE_QA_SCOPE)){
      await require('./pine-table-row-workspace.cjs').verifyTableRowWorkspace(browser,base,cookie,renderedPineBuild,process.env.PINE_QA_SCOPE.endsWith('-before'))
      return
    }
    if(['taiwan-v6-quote','taiwan-v6-quote-before'].includes(process.env.PINE_QA_SCOPE)){
      await require('./pine-quote-workspace.cjs').verifyQuoteWorkspace(browser,base,cookie,renderedPineBuild,process.env.PINE_QA_SCOPE==='taiwan-v6-quote-before')
      return
    }
    if(process.env.PINE_QA_SCOPE==='taiwan-v6-footprint'){
      await require('./pine-footprint-workspace.cjs').verifyFootprintWorkspace(browser,base,cookie,renderedPineBuild)
      return
    }
    if(['taiwan-v6-active','taiwan-v6-active-before'].includes(process.env.PINE_QA_SCOPE)){
      await require('./pine-active-workspace.cjs').verifyActiveWorkspace(browser,base,cookie,renderedPineBuild,process.env.PINE_QA_SCOPE==='taiwan-v6-active-before')
      return
    }
    if(process.env.PINE_QA_SCOPE==='taiwan-v6-enum'){
      await require('./pine-enum-workspace.cjs').verifyEnumWorkspace(browser,base,cookie,renderedPineBuild)
      return
    }
    if(process.env.PINE_QA_SCOPE==='taiwan-v6-looks'){
      await require('./pine-looks-workspace.cjs').verifyLooksWorkspace(browser,base,cookie,renderedPineBuild)
      return
    }
    if(process.env.PINE_QA_SCOPE==='taiwan-v6-strokes'){
      await require('./pine-stroke-workspace.cjs').verifyStrokeWorkspace(browser,base,cookie,renderedPineBuild)
      return
    }
    if(['taiwan-v6','taiwan-v6-charts'].includes(process.env.PINE_QA_SCOPE)){
      await verifyTaiwanReadouts(browser,true)
      await require('./pine-footprint-workspace.cjs').verifyFootprintWorkspace(browser,base,cookie,renderedPineBuild)
      await require('./pine-active-workspace.cjs').verifyActiveWorkspace(browser,base,cookie,renderedPineBuild)
      await require('./pine-enum-workspace.cjs').verifyEnumWorkspace(browser,base,cookie,renderedPineBuild)
      await require('./pine-stroke-workspace.cjs').verifyStrokeWorkspace(browser,base,cookie,renderedPineBuild)
      await require('./pine-quote-workspace.cjs').verifyQuoteWorkspace(browser,base,cookie,renderedPineBuild)
      await require('./pine-table-row-workspace.cjs').verifyTableRowWorkspace(browser,base,cookie,renderedPineBuild)
      await require('./pine-quote-workspace.cjs').verifyTableIndexWorkspace(browser,base,cookie,renderedPineBuild)
      await require('./pine-looks-workspace.cjs').verifyLooksWorkspace(browser,base,cookie,renderedPineBuild)
      // Stage the chart comparisons first. A subsequent full v6 run also
      // checks the coverage CSV embedded in the newly packaged build.
      if(process.env.PINE_QA_SCOPE==='taiwan-v6-charts')return
      await verify(browser,false)
      await verify(browser,true)
      console.log('Taiwan Pine v6 scope, source text, stock chart values and the published-version check matched on desktop and mobile.')
      return
    }
    await verifyTaiwanReadouts(browser)
    await verifyLiveRequestedUpdate(browser)
    await verify(browser,false)
    await verify(browser,true)
  }finally{await browser.close()}
}
main().catch(e => { console.error(e); process.exitCode = 1 })
