const assert = require('node:assert/strict')
const path = require('node:path')
const { build } = require('esbuild')
const { chromium } = require('playwright')
const { ctrlWheel } = require('./ctrl-wheel.cjs')
const p2Fixture = require('../../../testdata/p2-horns-1802.json')

// Render the production chart components with deterministic prices and no database.
const iso = time => new Date(time).toISOString()
const bars = Array.from({length:180}, (_, i) => ({
  date:iso(Date.UTC(2026, 0, 1 + i)).slice(0,10), open:100+i, close:101+i, low:99+i, high:102+i,
  change:1, volume:100000+i*1000, foreign_net:i*100, broker_net:-i*50, trust_net:i*30
}))
function responseFor(url) {
  if(url.pathname==='/api/v1/indicators/2330/history') return {items:bars.map((bar,i)=>{
    const difference=[7,0,null,-7][i%4]
    return {date:bar.date,foreign:[],broker:[],trust:[],broker_branch_counts:difference==null?null:
      {buyers:35,sellers:35-difference,difference,revision:1}}
  })}
  if (url.pathname.includes('/candles/')) {
    const interval = Number(url.searchParams.get('interval'))
    return {items:bars.slice(0,Math.min(180,Math.ceil(270/interval))).map((bar, i) => {
      const start=Date.UTC(2026,10,18,1,i*interval)
      return {...bar,date:'2026-11-18',start:iso(start),end:iso(start+interval*60000),session:'regular',source:'official'}
    })}
  }
  if (url.pathname.endsWith('/history')) return {gaps:[],items:bars.map(bar => ({
    ...bar,product:url.pathname.includes('IDX')?'TAIEX':'TX',missing:[],session:'day',
    trading_date:bar.date,start:bar.date+'T01:00:00Z',end:bar.date+'T05:30:00Z',source:'official'
  }))}
  return {items:[]}
}

async function checkWheel(page, chart, price, back) {
  await price.evaluate(el => el.scrollIntoView({block:'start'}))
  const box = await price.boundingBox(), x=box.x+box.width*.45, y=box.y+100
  const range = () => chart.evaluate(el => [el.dataset.visibleFrom,el.dataset.visibleTo])
  const span = r => Date.parse(r[1])-Date.parse(r[0])
  const original = await range()
  const outsideAllowed = await price.evaluate(el => {
    const rect=el.getBoundingClientRect()
    return el.dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,ctrlKey:true,deltaY:-120,
      clientX:rect.left+2,clientY:rect.top+100}))
  })
  assert.equal(outsideAllowed,true,'Ctrl + wheel on the axis should retain the browser default')
  const scroll = page.locator('main')
  const top = await scroll.evaluate(el => el.scrollTop)
  await page.mouse.move(x,y)
  await page.mouse.wheel(0,80)
  await page.waitForFunction(old => document.querySelector('main').scrollTop>old,top)
  assert.deepEqual(await range(),original,'ordinary wheel changed the chart')
  await price.evaluate(el => el.scrollIntoView({block:'start'}))
  const updated = await price.boundingBox()
  await page.mouse.move(x,updated.y+100)
  await ctrlWheel(page,-170)
  async function waitForRangeChange([from,to]) {
    await page.waitForFunction(([el,from,to]) => el.dataset.visibleFrom!==from || el.dataset.visibleTo!==to,
      [await chart.elementHandle(),from,to])
  }
  await waitForRangeChange(original)
  const closer = await range()
  assert.ok(span(closer)<span(original),'Ctrl + wheel up must zoom in')
  await page.waitForTimeout(220) // Separate wheel gestures have independent history entries.
  await ctrlWheel(page,140)
  await waitForRangeChange(closer)
  assert.ok(span(await range())>span(closer),'Ctrl + wheel down must zoom out')
  await back.click()
  assert.deepEqual(await range(),closer)
  await back.click()
  assert.deepEqual(await range(),original)
}

async function checkTooltip(page, plot, tip, bounds={}) {
  await plot.evaluate(el => el.scrollIntoView({block:'center'}))
  const box=await plot.boundingBox(), x0=box.x+(bounds.left??54), x1=box.x+box.width-(bounds.right??65)
  const top=box.y+(bounds.top??0), height=bounds.height??box.height
  async function sample(fraction,y) {
    await page.mouse.move(x0+(x1-x0)*fraction,top+y*height)
    await tip.waitFor({state:'visible'})
    return tip.evaluate(el=>{
      const rect=el.getBoundingClientRect()
      return {x:rect.x,y:rect.y,right:rect.right,bottom:rect.bottom,content:el.textContent,
        fits:el.scrollWidth<=el.clientWidth+1 && el.scrollHeight<=el.clientHeight+1}
    })
  }
  const a=await sample(.307,.35), b=await sample(.307,.65)
  assert.equal(b.content,a.content)
  assert.ok(Math.abs(b.y-a.y)>1,'tooltip must follow vertical movement on the same candle')
  await page.mouse.click(x0+(x1-x0)*.307,top+.65*height)
  const left=await sample(.01,.5), right=await sample(.99,.5)
  assert.equal(left.content,a.content,'pinned tooltip changed date')
  assert.equal(right.content,a.content,'pinned tooltip changed date')
  assert.ok(Math.max(a.x,left.x,right.x)-Math.min(a.x,left.x,right.x)>1,'tooltip must follow horizontal movement: '+JSON.stringify({left,right,width:box.width}))
  for(const item of [left,right]){
    assert.ok(item.x>=box.x-1 && item.right<=box.x+box.width+1 && item.y>=0 && item.bottom<=page.viewportSize().height+1)
    assert.ok(item.fits,'tooltip text clipped')
  }
  await page.mouse.move(box.x+2,top+height*.5)
  await tip.waitFor({state:'hidden'})
  await plot.focus()
  await page.keyboard.press('Escape')
}

async function run() {
  const bundle=await build({entryPoints:[path.join(__dirname,'../fixtures/candle-interactions.tsx')],bundle:true,
    jsx:'automatic',outdir:'fixture',write:false,define:{'process.env.NODE_ENV':'"production"'}})
  const browser=await chromium.launch(process.env.CHART_QA_CHROME?{executablePath:process.env.CHART_QA_CHROME}:{channel:'chrome'})
  try {
    for(const width of [1440,390]){
      const page=await browser.newPage({viewport:{width,height:900}}), errors=[]
      let preferences={}, historyReads=0
      const chartPreferences = {}
      page.on('pageerror',e=>errors.push(e.message))
      await page.route('http://chart.test/**',async route=>{
        const url=new URL(route.request().url())
        if(url.pathname==='/api/v1/preferences/chart-indicators'){
          if(route.request().method()==='PUT'){
            const {timeframe,value}=route.request().postDataJSON()
            chartPreferences[timeframe]=value
          }
          return route.fulfill({json:{items:chartPreferences}})
        }
        if(url.pathname==='/api/v1/preferences/workbench'){
          if(route.request().method()==='PUT') preferences=route.request().postDataJSON().value
          return route.fulfill({json:{value:preferences}})
        }
        if(url.pathname==='/api/v1/indicators/2330/history') historyReads++
        if(url.pathname.startsWith('/api/'))return route.fulfill({json:responseFor(url)})
        const asset=bundle.outputFiles.find(f=>path.basename(f.path)===url.pathname.slice(1))
        if(asset)return route.fulfill({body:asset.text,contentType:asset.path.endsWith('.css')?'text/css':'text/javascript'})
        const prices=url.searchParams.get('symbol')===p2Fixture.symbol
          ? p2Fixture.bars.map(bar=>Object.fromEntries(p2Fixture.columns.map((key,i)=>[key,bar[i]]))) : bars
        return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/candle-interactions.css"><div id="root"></div><script id="prices" type="application/json">'+JSON.stringify(prices)+'</script><script src="/candle-interactions.js"></script>'})
      })
      await page.goto('http://chart.test/?chart=day&symbol=1802')
      const panel=page.locator('[data-panel="bandwidth"]')
      const lookback=panel.getByRole('combobox',{name:'P2 喇叭回看'})
      await panel.locator('[data-key="2026-10-07"][data-horn="bull"]').waitFor()
      const markers=()=>panel.locator('[data-horn]').evaluateAll(nodes=>nodes
        .filter(n=>n.dataset.key>='2026-10-06' && n.dataset.key<='2026-10-08')
        .map(n=>[n.dataset.key,n.dataset.horn]))
      const oct7=['2026-10-07','bull'], oct8=['2026-10-08','bull']
      assert.equal(await lookback.inputValue(),'60')
      assert.deepEqual(await markers(),[oct7])
      await lookback.selectOption('120')
      await panel.locator('[data-key="2026-10-08"][data-horn="bull"]').waitFor()
      assert.deepEqual(await markers(),[oct7,oct8])
      await page.reload()
      await panel.locator('[data-key="2026-10-08"][data-horn="bull"]').waitFor()
      assert.equal(await lookback.inputValue(),'120')
      await lookback.selectOption('60')
      await panel.locator('[data-key="2026-10-08"]').waitFor({state:'detached'})
      assert.deepEqual(await markers(),[oct7])
      console.log(width+'px: 1802 daily, Oct 6–8: 60 bars = Oct 7 bull; 120 bars = Oct 7 and 8 bull')
      for(const mode of ['day','minute','index','futures']){
        await page.goto('http://chart.test/?interval=1&market_interval=day&chart='+mode)
        const chart=page.locator(mode==='day'?'.price-chart':mode==='minute'?'.intraday-chart-wrap':'.market-chart')
        const price=mode==='day'?page.getByTestId('candle-plot'):chart
        await chart.locator('svg, canvas').first().waitFor()
        await page.waitForFunction(()=>document.querySelector('[data-visible-from]')?.dataset.visibleFrom)
        const back=page.getByRole('button',{name:'返回上一範圍',exact:true})
        await checkWheel(page,chart,price,back)
        if(mode==='day'){
          const counts=chart.locator('[data-panel="broker_branch_counts"]'), svg=counts.locator('svg')
          assert.equal(await counts.locator('xpath=preceding-sibling::*[1]').getAttribute('data-panel'),'broker_net')
          await svg.focus()
          await page.keyboard.press('End')
          assert.match(await counts.innerText(),/買家數 35 家 · 賣家數 42 家/)
          assert.match(await counts.innerText(),/-7 家/)
          await page.keyboard.press('ArrowLeft')
          assert.match(await counts.innerText(),/缺少完整分點日明細/)
          await page.keyboard.press('ArrowLeft')
          assert.match(await counts.innerText(),/買家數 35 家 · 賣家數 35 家/)
          await page.keyboard.press('ArrowLeft')
          assert.match(await counts.innerText(),/\+7 家/)
          await page.keyboard.press('Escape')
          for(const color of ['#ee7f87','#62c7aa']) assert.ok(await svg.locator('rect[fill="'+color+'"]').count()>0)
          const readsBeforeHover=historyReads
          for(const plot of await chart.locator('.volume-strip > svg, .technical-subpanel > svg').all())
            await checkTooltip(page,plot,chart.locator('.subchart-tooltip'))
          assert.equal(historyReads,readsBeforeHover)
          await page.locator('.panel-layout-controls summary').click()
          const toggle=page.getByRole('checkbox',{name:'買賣家數差',exact:true})
          const saved=page.waitForResponse(r=>r.url().endsWith('/preferences/workbench') && r.request().method()==='PUT')
          await toggle.uncheck()
          await saved
          await page.reload()
          await page.locator('.panel-layout-controls summary').click()
          await page.waitForFunction(()=>!document.querySelector('[data-panel="broker_branch_counts"]'))
          assert.equal(await toggle.isChecked(),false)
          await toggle.check()
          await counts.waitFor()
          await price.evaluate(el=>el.scrollIntoView({block:'center'}))
          const b=await price.boundingBox()
          await page.mouse.click(b.x+b.width*.45,b.y+100)
          const readout=chart.locator('.candle-info'), fixed=await readout.getAttribute('data-selected-date')
          await page.mouse.wheel(0,80)
          await page.waitForTimeout(100)
          assert.equal(await readout.getAttribute('data-selected-date'),fixed)
          assert.match(await readout.innerText(),/固定日期/)
          await price.focus()
          await page.keyboard.press('ArrowLeft')
          assert.ok((await readout.getAttribute('data-selected-date'))<fixed)
          await page.keyboard.press('Escape')
          await price.evaluate(el=>el.scrollIntoView({block:'center'}))
          const p=await price.boundingBox()
          await page.mouse.move(p.x+p.width*.3,p.y+100)
          await page.mouse.down()
          await page.mouse.move(p.x+p.width*.65,p.y+100,{steps:6})
          await page.mouse.up()
          assert.equal(await back.isEnabled(),true,'brush did not create a range')
          await back.click()
        }
        if(mode==='minute'){
          for (const plot of await page.locator('.technical-subpanel > svg').all())
            await checkTooltip(page,plot,page.locator('.subchart-tooltip'))
          const volume=await chart.evaluate(el=>({top:+el.dataset.volumeTop,height:+el.dataset.volumeHeight}))
          await checkTooltip(page,chart,chart.getByRole('tooltip'),volume)
          const b=await chart.boundingBox(), x=b.x+b.width*.5
          await page.mouse.move(x,b.y+100)
          assert.match(await chart.getByRole('tooltip').innerText(),/相對前根/)
          await page.mouse.move(x,b.y+volume.top+volume.height/2)
          assert.doesNotMatch(await chart.getByRole('tooltip').innerText(),/相對前根/)
        }
      }
      assert.deepEqual(errors,[])
      await page.close()
      console.log(width+'px: stock day/minute, index and futures interactions passed')
    }
  } finally { await browser.close() }
}
run().catch(e=>{console.error(e);process.exitCode=1})
