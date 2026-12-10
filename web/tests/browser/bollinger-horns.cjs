// Run against TestChartNavigationPreview's disposable stock universe.
const assert = require('node:assert/strict')
const {chromium} = require('playwright')

async function main() {
  const browser = await chromium.launch({headless:true, executablePath:process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await browser.newPage({viewport:{width:1440,height:960}})
  const base = 'http://127.0.0.1:8081'
  const button = name => page.getByRole('button',{name,exact:true})
  const panel = page.locator('[data-panel="bandwidth"]')
  const markers = async () => panel.locator('[data-horn]').evaluateAll(nodes=>nodes.map(n=>[n.dataset.key,n.dataset.horn]))
  const errors = []
  page.on('pageerror',error=>errors.push(error.message))
  try {
    await page.goto(base+'/__qa/enter')
    await button('6M').click()
    await panel.locator('[data-horn="bear"]').first().waitFor()
    const history = await markers()
    const chartLookback = panel.getByRole('combobox',{name:'P2 喇叭回看'})
    assert.equal(await chartLookback.inputValue(),'60')
    await chartLookback.selectOption('120')
    const longHistory = await markers()
    const longBullDate = longHistory.filter(([,horn])=>horn==='bull').at(-1)[0]
    await chartLookback.selectOption('60')
    const dateOf = direction => history.filter(([,horn])=>horn===direction).at(-1)[0]
    const bearDate = dateOf('bear'), bullDate = dateOf('bull')
    const bearMarker = panel.locator('[data-key="'+bearDate+'"]')
    await bearMarker.hover({force:true})
    await panel.locator('.horn-legend strong').filter({hasText:'布林空喇叭'}).waitFor()
    const sixMonthStart = await panel.getAttribute('data-visible-from')
    await button('1M').click()
    await page.waitForFunction(start=>document.querySelector('[data-panel="bandwidth"]')?.dataset.visibleFrom>start,sixMonthStart)
    const from = await panel.getAttribute('data-visible-from'), to = await panel.getAttribute('data-visible-to')
    assert.deepEqual(await markers(),history.filter(([key])=>key>=from && key<=to))

    await button('分時／分鐘 K').click()
    for(const interval of [1,5,10,15,30,60]){
      await button(interval+' 分').click()
      await panel.locator('.horn-legend').waitFor()
      assert.match(await panel.innerText(),/布林 20 期／2 倍/)
    }
    await button('1 分').click()
    await panel.locator('[data-horn]').first().waitFor()
    await page.getByText('參數與計算方式',{exact:true}).click()
    await page.getByLabel('布林期數',{exact:true}).fill('3')
    await button('套用並儲存').click()
    await panel.getByText('布林 3 期／2 倍',{exact:true}).waitFor()

    await page.goto(base)
    await button('快速選股').click()
    const editor = page.locator('.screener-editor')
    const screenLookback = editor.getByRole('combobox',{name:'P2 喇叭回看'})
    // 快速套用's picker: tick one horn (the other is unticked), optionally set its lookback, apply.
    const picker = page.getByRole('dialog',{name:'快速套用條件'})
    async function quick(scope,name,lookback) {
      await scope.getByRole('button',{name:'快速套用',exact:true}).click()
      await picker.waitFor()
      await picker.getByRole('checkbox',{name:new RegExp('^'+name)}).check()
      if(lookback) await picker.getByLabel('P2 喇叭回看').selectOption(lookback)
      await picker.getByRole('button',{name:'套用',exact:true}).click()
      await picker.waitFor({state:'detached'})
    }
    const applied = scope => scope.locator('.quick-apply-applied').innerText()
    // The horn setting shows beside the button once a horn is among the conditions.
    assert.equal(await screenLookback.count(),0)
    await editor.getByRole('button',{name:'快速套用',exact:true}).click()
    assert.equal(await picker.getByLabel('P2 喇叭回看').inputValue(),'60')
    await page.keyboard.press('Escape')
    await quick(editor,'布林空喇叭','120')
    await quick(editor,'布林空喇叭')
    assert.equal(await editor.locator('.is-leaf').count(),1)
    assert.equal(await screenLookback.inputValue(),'120')
    await editor.getByLabel('指定代號（逗號或空格分隔）').fill('2330')
    await editor.getByLabel('範本名稱').fill('喇叭驗收')
    await button('保存範本').click()
    await editor.getByRole('status').filter({hasText:'選股範本已保存'}).waitFor()
    await screenLookback.selectOption('60')
    await page.locator('.strategy-list').getByRole('button',{name:'喇叭驗收',exact:true}).click()
    assert.equal(await applied(editor),'已套用：布林空喇叭')
    assert.equal(await screenLookback.inputValue(),'120')
    await editor.getByLabel('日期模式').selectOption('single')
    const result = page.locator('.screening-result')
    async function run(label,field) {
      const sent = page.waitForResponse(r=>r.url().endsWith('/screening-runs') && r.request().method()==='POST')
      await button(label).click()
      const response = await sent
      assert.equal(response.status(),202)
      const request = response.request().postDataJSON()
      assert.deepEqual(request.definition.symbols,['2330'])
      assert.equal(request.definition.condition.children.length,1)
      assert.equal(request.definition.condition.children[0].left.field,field)
      assert.equal(request.definition.horn_lookback,Number(await screenLookback.inputValue()))
      const {id} = await response.json()
      await page.waitForFunction(id=>new URLSearchParams(location.search).get('screen_run')===String(id),id)
      await page.waitForFunction(async id=>(await (await fetch('/api/v1/screening-runs/'+id)).json()).state==='completed',id)
      return request
    }
    await quick(editor,'布林多喇叭')
    await editor.getByLabel('分析日期',{exact:true}).fill(longBullDate)
    await run('開始選股','boll_bull_horn')
    await result.locator('tbody .screening-stock button').first().click()
    await panel.locator('[data-horn="bull"][data-key="'+longBullDate+'"]').waitFor()
    assert.equal(await chartLookback.inputValue(),'120')
    await button('← 返回').click()
    await screenLookback.selectOption('60')
    for(const [name,field,date] of [['布林空喇叭','boll_bear_horn',bearDate],['布林多喇叭','boll_bull_horn',bullDate]]){
      await quick(editor,name)
      await editor.getByLabel('分析日期',{exact:true}).fill(date)
      assert.equal((await run('開始選股',field)).date,date)
      await result.locator('tbody tr').filter({hasText:date}).filter({hasText:name+'：是'}).waitFor()
    }
    await button('二次篩選：從符合的 1 檔再加條件').click()
    const refineDialog = page.getByRole('dialog',{name:'二次篩選'})
    await quick(refineDialog,'布林空喇叭')
    assert.equal(await applied(refineDialog),'已套用：布林空喇叭')
    const refined = page.waitForResponse(r=>r.url().endsWith('/screening-runs') && r.request().method()==='POST')
    await refineDialog.getByRole('button',{name:/^執行二次篩選/}).click()
    const refinement = (await refined).request().postDataJSON()
    assert.ok(refinement.parent_run_id)
    // The previous round's bull horn AND the bear horn added in the dialog.
    assert.equal(refinement.definition.condition.children.length,2)
    assert.equal(refinement.definition.condition.children[1].children[0].left.field,'boll_bear_horn')
    await result.getByRole('button',{name:'未符合 · 1',exact:true}).click()
    await result.locator('tbody tr').filter({hasText:'布林空喇叭：否'}).waitFor()
    assert.deepEqual(errors,[])
    console.log('Matched daily chart and worker on '+bullDate+' (bull), '+bearDate+' (bear). Minute charts, zoom, template and refinement passed.')
  } finally {
    await browser.close()
  }
}
main().catch(error=>{console.error(error);process.exitCode=1})
