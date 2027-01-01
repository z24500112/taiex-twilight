// Run against TestChartNavigationPreview's disposable database and fixture identity.
// A phone has a page of its own (stock-phone.cjs): 700 is the computer's at its narrowest.
const {chromium}=require('playwright')
const assert=require('node:assert/strict')
const base='http://127.0.0.1:8081'
function offset(date, days) {
  const value=new Date(date+'T12:00:00Z')
  value.setUTCDate(value.getUTCDate()+days)
  return value.toISOString().slice(0,10)
}
function previousTradingDay(day) {
  do {day=offset(day,-1)} while([0,6].includes(new Date(day+'T12:00:00Z').getUTCDay()))
  return day
}
async function verify(browser,mobile) {
  const context=await browser.newContext({viewport:mobile?{width:700,height:844}:{width:1500,height:1000},hasTouch:mobile})
  try {
    const page=await context.newPage()
    const errors=[]
    page.on('pageerror',e=>errors.push(e.message))
    await page.goto(base+'/__qa/enter')
    const api=base+'/api/v1'
    const {csrf}=await (await context.request.get(api+'/auth/me')).json()
    const {defaults}=await (await context.request.get(api+'/rule-fields')).json()
    const save=async(type)=>{
      const response=await context.request.post(api+'/strategies',{headers:{'X-CSRF-Token':csrf},data:{definition:{...defaults,type},name:'日期驗收 '+type}})
      assert.equal(response.status(),200,await response.text())
      return String((await response.json()).id)
    }
    const daily=await save('short'),minute=await save('intraday')
    await page.reload()
    const toggle=page.getByRole('button',{name:'策略／籌碼',exact:true})
    const date=page.getByLabel('判定日期'),cutoff=page.getByLabel('研究分析日期')
    if(mobile)await toggle.click()
    const plot=page.getByTestId('candle-plot'),readout=page.getByTestId('candle-info')
    await plot.waitFor({state:'attached'})
    let latest=await cutoff.inputValue()
    // The fixture includes today's candles even before the formal daily update is available.
    const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Taipei'}).format(new Date())
    if(latest===today){
      latest=previousTradingDay(latest)
      await cutoff.fill(latest)
      await page.waitForFunction(day=>document.querySelector('.price-chart')?.getAttribute('data-visible-to')===day,latest)
    }
    let sunday=offset(latest,-8)
    while(new Date(sunday+'T12:00:00Z').getUTCDay()!==0)sunday=offset(sunday,-1)
    const friday=offset(sunday,-2),thursday=offset(friday,-1)
    const sidebar=page.locator('.workbench-side')
    async function checkSidebar(day) {
      const displayDate=day.replaceAll('-','/')
      await sidebar.getByRole('heading',{name:'SOP · '+displayDate,exact:true}).waitFor()
      await sidebar.getByRole('heading',{name:'法人近5日 · '+displayDate,exact:true}).waitFor()
      await sidebar.getByRole('heading',{name:displayDate+' 的分析',exact:true}).waitFor()
      // QA stores the day of the month as this SOP metric, so a changed heading alone cannot pass.
      const sopMetric=sidebar.locator('.signal-heading + .indicator-grid > div').filter({hasText:'投信 3 日／成交量'})
      await sopMetric.getByText(Number(day.slice(-2)).toFixed(2)+'%',{exact:true}).waitFor()
      const res=await context.request.get(api+'/indicators/2330?date='+day+'&exact=true')
      assert.equal(res.status(),200)
      const totals=await res.json()
      for (const [i,actor] of ['foreign','trust'].entries()) {
        assert.notEqual(totals[actor+'_net_shares'],null)
        const ratio=(100*totals[actor+'_ratio']).toFixed(2)+'%'
        const cell=sidebar.locator('.institutional-indicators .indicator-grid > div').nth(i)
        await cell.getByText(ratio,{exact:true}).waitFor()
        const lots=totals[actor+'_net_shares']/1000
        const rounded=Math.round(Math.abs(lots))
        const volume=(rounded===0?'':lots>0?'+':'−')+rounded.toLocaleString('zh-TW')+' 張'
        await cell.getByText(volume,{exact:true}).waitFor()
      }
    }
    // The built-in SOP also follows a pin before any custom draft is selected.
    await date.fill(sunday)
    await checkSidebar(friday)
    await date.fill(latest)
    await checkSidebar(latest)
    await page.getByLabel('研究策略').selectOption(daily)
    await page.getByText('判定時間 '+latest,{exact:true}).waitFor()
    let release,started
    const held=new Promise(r=>release=r), intercepted=new Promise(r=>started=r)
    await page.route('**/strategies/preview',async route=>{
      if(route.request().postDataJSON().date!==friday)return route.continue()
      const response=await route.fetch()
      started()
      await held
      await route.fulfill({response}).catch(()=>{})
    })
    await date.fill(sunday)
    await intercepted
    assert.equal(await date.inputValue(),friday)
    assert.equal(await readout.getAttribute('data-selected-date'),friday)
    await page.getByText(sunday+' 無可用 K 棒，已鎖定 '+friday+'。',{exact:true}).waitFor()
    if(mobile)await toggle.click()
    await plot.press('ArrowLeft')
    if(mobile)await toggle.click()
    await page.getByText('判定時間 '+thursday,{exact:true}).waitFor()
    release()
    await checkSidebar(thursday)
    assert.equal(await date.inputValue(),thursday)
    assert.equal(await cutoff.inputValue(),latest)
    await date.fill('1990-01-01')
    await page.getByText(/最早可選日期為/).waitFor()
    assert.equal(await date.inputValue(),thursday)
    if(mobile)await toggle.click()
    await page.getByRole('button',{name:'取消固定',exact:true}).click()
    if(mobile)await toggle.click()
    assert.equal(await date.inputValue(),await page.locator('.price-chart').getAttribute('data-visible-to'))
    if(mobile)await toggle.click()
    await plot.hover({position:{x:80,y:80}})
    if(mobile)await toggle.click()
    assert.equal(await date.inputValue(),latest)
    await checkSidebar(latest)
    if(mobile)await toggle.click()
    await page.getByRole('button',{name:'分時／分鐘 K',exact:true}).click()
    await page.getByLabel('盤中行情日期').waitFor()
    if(mobile)await toggle.click()
    await page.getByLabel('研究策略').selectOption(minute)
    const minuteDay=previousTradingDay(latest)
    await date.fill(minuteDay)
    await page.getByText(new RegExp('判定時間 '+minuteDay+' [0-9]{2}:')).waitFor()
    assert.equal(await page.getByLabel('盤中行情日期').inputValue(),minuteDay)
    await checkSidebar(minuteDay)
    await page.locator('.minute-info').getByText('已固定',{exact:true}).waitFor({state:'attached'})
    assert.equal(await cutoff.inputValue(),latest)
    await cutoff.fill(thursday)
    await page.getByText('所選交易日尚無可判定的正式行情',{exact:false}).first().waitFor({state:'attached'})
    assert.deepEqual(errors,[])
    console.log((mobile?'mobile':'desktop')+' verified picker, chart pin, race, clearing, cutoff and minute date')
  } finally {await context.close()}
}
;(async()=>{
  const browser=await chromium.launch({headless:true,...(process.env.CHART_QA_CHROME?{executablePath:process.env.CHART_QA_CHROME}:{})})
  try{await verify(browser,false);await verify(browser,true)}finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1})
