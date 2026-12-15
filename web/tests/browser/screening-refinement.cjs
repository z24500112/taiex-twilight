const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const {pickField} = require('./field-picker.cjs')

async function checkScreeningDetail(page, result, date) {
  const rows = result.locator('tbody tr')
  const first = rows.first().getByRole('button',{name:'逐條判斷'})
  const dialog = page.getByRole('dialog',{name:/逐條判斷/})
  const name = await rows.first().locator('.screening-stock button').innerText()
  const symbol = name.split(' ')[0]
  const url = '**/screening-runs/*/results/'+symbol+'?date='+date
  let release
  const held = new Promise(resolve=>{release=resolve})
  await page.route(url,async route=>{
    await held
    await route.fulfill({status:503,json:{error:'測試暫時無法讀取'}})
  },{times:1})
  try {
    await first.click()
    await dialog.getByRole('status').waitFor()
    assert.equal(await dialog.locator('time').innerText(),date)
    assert.ok((await dialog.getByRole('heading').innerText()).includes(name))
  } finally { release() }
  await dialog.getByRole('alert').waitFor()
  await dialog.getByRole('button',{name:'重新載入'}).click()
  await dialog.locator('.condition-group').first().waitFor()
  assert.match(await dialog.innerText(),/實際/)
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'detached'})
  assert.ok(await first.evaluate(el=>el===document.activeElement))

  for(const width of [1440,1024,768,390,320]){
    await page.setViewportSize({width,height:720})
    const table=result.locator('.table-scroll')
    assert.ok(await table.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'result table overflows at '+width)
    const row=rows.nth(1), trigger=row.getByRole('button',{name:'逐條判斷'})
    assert.ok(await trigger.evaluate(el=>{
      const button=el.getBoundingClientRect(),table=el.closest('.table-scroll').getBoundingClientRect()
      return button.left>=table.left-1 && button.right<=table.right+1
    }),'action outside the table at '+width)
    await trigger.click()
    await dialog.locator('.condition-group').first().waitFor()
    assert.ok((await dialog.getByRole('heading').innerText()).includes(await row.locator('.screening-stock button').innerText()))
    assert.ok(await dialog.evaluate(el=>{
      const r=el.getBoundingClientRect(),body=el.querySelector('.screening-detail-body')
      return r.x>=0 && r.right<=innerWidth && r.y>=0 && r.bottom<=innerHeight && body.scrollWidth<=body.clientWidth+1
    }),'dialog outside viewport at '+width)
    if(width===390) await page.mouse.click(2,2)
    else await dialog.getByRole('button',{name:'關閉明細'}).click()
    await dialog.waitFor({state:'detached'})
    assert.ok(await trigger.evaluate(el=>el===document.activeElement))
  }
  await page.setViewportSize({width:1280,height:720})
}

// Runs against the isolated TestChartNavigationPreview fixture.
async function main() {
  const browser = await chromium.launch({headless:true, executablePath:process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await browser.newPage()
  const base = 'http://127.0.0.1:8081'
  try {
    await page.goto(base + '/__qa/enter')
    await page.goto(base + '/')
    await page.getByRole('button',{name:'快速選股',exact:true}).click()
    const editor = page.locator('.screener-editor')
    const result = page.locator('.screening-result')
    const button = (name) => page.getByRole('button',{name,exact:true})
    const submit = async (label) => {
      const pending = page.waitForResponse(r => r.url().endsWith('/screening-runs') && r.request().method()==='POST')
      await button(label).click()
      const response = await pending
      assert.equal(response.status(),202)
      return {run:await response.json(),body:response.request().postDataJSON()}
    }
    const submitIn = async (scope, name) => {
      const pending = page.waitForResponse(r => r.url().endsWith('/screening-runs') && r.request().method()==='POST')
      await scope.getByRole('button',{name}).click()
      const response = await pending
      assert.equal(response.status(),202)
      return {run:await response.json(),body:response.request().postDataJSON()}
    }
    const dialog = page.getByRole('dialog',{name:'二次篩選'})
    const lineage = result.getByRole('navigation',{name:'篩選歷程'})
    await editor.getByLabel('包含 ETF').check()
    await pickField(editor.locator('.is-leaf').getByLabel('欄位或常數').nth(1),'$constant')
    const threshold = editor.getByLabel('比較值',{exact:true})
    await threshold.fill('10')
    const first = await submit('開始選股')
    const refine = result.getByRole('button',{name:'二次篩選：從符合的 2 檔再加條件'})
    await refine.waitFor()
    // The refinement has a dialog of its own: the template editor keeps the
    // user's draft, and the dialog shows what the previous round applied.
    await threshold.fill('99')
    await refine.click()
    await dialog.waitFor()
    assert.ok((await dialog.innerText()).includes('分析日 '+first.run.date))
    assert.ok((await dialog.locator('.refine-inherited').innerText()).includes('10'))
    await dialog.getByRole('button',{name:'取消'}).first().click()
    await dialog.waitFor({state:'detached'})
    assert.equal(await threshold.inputValue(),'99')
    assert.ok(await refine.evaluate(el=>el===document.activeElement))
    await refine.click()
    const added = dialog.locator('.refine-added')
    // The dialog starts without a condition; it cannot run until one is added.
    assert.ok(await dialog.getByRole('button',{name:/^執行二次篩選/}).isDisabled())
    await added.getByRole('button',{name:'＋新增條件'}).click()
    // The field list opens over the dialog and can be searched; Escape
    // closes the list alone and leaves the dialog open.
    const addedField = added.locator('.is-leaf').getByLabel('欄位或常數').nth(0)
    await addedField.click()
    const fieldList = dialog.locator('.field-picker-popup')
    await fieldList.getByRole('combobox',{name:'搜尋欄位'}).fill('收盤價')
    assert.deepEqual(await fieldList.locator('[role=option]').evaluateAll(els=>els.map(e=>e.dataset.value)),['close'])
    await fieldList.getByRole('combobox',{name:'搜尋欄位'}).press('Escape')
    await fieldList.waitFor({state:'detached'})
    assert.ok(await dialog.isVisible())
    assert.ok(await addedField.evaluate(el=>el===document.activeElement))
    await pickField(addedField,'close','收盤價')
    await pickField(added.locator('.is-leaf').getByLabel('欄位或常數').nth(1),'$constant')
    await added.getByLabel('比較值',{exact:true}).fill('1')
    const child = await submitIn(dialog,/^執行二次篩選/)
    assert.equal(child.body.parent_run_id,first.run.id)
    assert.equal(child.body.date,first.run.date)
    // The previous round's condition AND the added one.
    assert.equal(child.body.definition.condition.op,'and')
    assert.equal(child.body.definition.condition.children.length,2)
    assert.equal(child.run.total,2)
    await dialog.waitFor({state:'detached'})
    await result.getByRole('heading',{name:'二次篩選結果 #'+child.run.id,exact:true}).waitFor()
    await lineage.getByRole('button',{name:new RegExp('#'+first.run.id+' 選股')}).waitFor()
    await result.getByText('本輪新增',{exact:true}).waitFor()
    await page.reload()
    await result.getByRole('button',{name:'全部 · 2'}).click()
    await result.getByLabel('結果排序',{exact:true}).selectOption('symbol')
    await result.getByLabel('結果排序方向').selectOption('asc')
    for(const [label,format] of [['Excel','xlsx'],['CSV','csv'],['JSON','json']]){
      const response = page.waitForResponse(r => r.url().includes('/export?'))
      const download = page.waitForEvent('download')
      await button(label).click()
      const url = new URL((await response).url())
      assert.equal(url.searchParams.get('status'),'')
      assert.equal(url.searchParams.get('sort'),'symbol')
      assert.equal(url.searchParams.get('direction'),'asc')
      const file = await download
      assert.equal(file.suggestedFilename(),`screening-${first.run.date}-${child.run.id}-all.${format}`)
      assert.equal(await file.failure(),null)
    }
    await lineage.getByRole('button',{name:new RegExp('#'+first.run.id+' 選股')}).click()
    await result.getByRole('heading',{name:'選股結果 #'+first.run.id,exact:true}).waitFor()
    assert.equal(await editor.getByLabel('日期模式').inputValue(),'latest')
    await editor.getByLabel('指定代號（逗號或空格分隔）').fill('')
    await editor.getByLabel('包含 ETF').check()
    await pickField(editor.locator('.is-leaf').getByLabel('欄位或常數').nth(1),'$constant')
    await threshold.fill('10')
    await editor.getByLabel('日期模式').selectOption('range')
    const last=first.run.date
    const start=new Date(Date.parse(last+'T00:00:00Z')-20*86400000).toISOString().slice(0,10)
    await editor.getByLabel('選股起日').fill(start)
    await editor.getByLabel('選股迄日').fill(last)
    const range=await submit('開始選股')
    assert.equal(range.body.start,start)
    assert.equal(range.body.end,last)
    const select=result.getByLabel('查看交易日')
    await select.waitFor()
    assert.equal(await select.inputValue(),last)
    assert.equal(await select.locator('option').count(),15)
    const firstDay=await select.locator('option').first().getAttribute('value')
    await select.selectOption(firstDay)
    await page.reload()
    assert.equal(await select.inputValue(),firstDay)
    await checkScreeningDetail(page,result,firstDay)
    await result.getByLabel('匯出範圍').selectOption('range')
    const whole=page.waitForResponse(r=>r.url().includes('/export?')&&r.url().includes('scope=range'))
    await button('JSON').click()
    const response=await whole
    assert.equal(response.status(),200)
    assert.ok(response.headers()['content-disposition'].includes(start+'_'+last))
    const rows=(await response.json()).items
    assert.equal(rows.length,30)
    assert.deepEqual([...new Set(rows.map(row=>row.date))],await select.locator('option').evaluateAll(nodes=>nodes.map(n=>n.value)))
    await refine.click()
    assert.ok((await dialog.innerText()).includes('分析日 '+firstDay))
    await dialog.locator('.refine-added').getByRole('button',{name:'＋新增條件'}).click()
    const daily=await submitIn(dialog,/^執行二次篩選/)
    assert.equal(daily.run.date,firstDay)
    assert.equal(daily.run.total,2)
    console.log('PASS: refinement dialog, lineage, 15-day selector, date restoration and downloads')
  } finally {
    await page.request.post(base+'/__qa/finish').catch(()=>{})
    await browser.close()
  }
}
main().catch(error => {console.error(error);process.exitCode=1})
