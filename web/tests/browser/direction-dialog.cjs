const assert = require('node:assert/strict')
const path = require('node:path')
const { chromium } = require('playwright')

// Exercise the built UI against saved-signal fixtures, without a live account.
const dist = path.resolve(__dirname, '../../dist')
const date = '2026-11-20'
const stock = {
  name:'台泥', symbol:'1101', market:'twse', kind:'stock', list_signal:'none', direction:'bearish',
  direction_basis:'broker-interval-daily-lots-v1', direction_trust_min:0.02,
  direction_conditions:{A:false,B:false,C:false,D:true},
  percent_direction:{direction:'neutral',conditions:{A:false,B:false,C:false,D:false}},
  metrics:{broker_lots_1:-8213,broker_lots_5:-1129,broker_lots_10:4438,broker_lots_20:68741,
    m1:-0.03,m5:-0.02,m10:-0.02,m20:-0.04,
    trust_days:-4,broker_days:-1,trust_ratio:-0.01335836926342652}
}
const cases = [
  stock,
  {...stock,symbol:'1102',name:'臨界值',direction:'neutral',metrics:{...stock.metrics,trust_ratio:0.01999999,
    trust_days:1,broker_lots_1:-1129},direction_conditions:{A:false,B:true,C:false,D:false}},
  {...stock,symbol:'1104',name:'恰達門檻',direction:'bullish',metrics:{...stock.metrics,trust_ratio:0.02,trust_days:1,
    broker_lots_1:80,broker_lots_5:50,broker_lots_10:30,broker_lots_20:10},direction_conditions:{A:true,B:true,C:true,D:false}},
  {...stock,symbol:'1103',name:'缺檔',direction:'insufficient',metrics:{...stock.metrics,broker_lots_5:null},
    direction_conditions:null,missing:['主5區間淨張數','5日投信股本比例']},
  {...stock,symbol:'0050',name:'測試基金',kind:'etf',direction:'not_applicable',metrics:null,direction_conditions:null},
]
const legacy = {...stock,direction:'bullish',direction_basis:null,direction_trust_min:0.025,
  percent_direction:{direction:'bullish',conditions:{A:true,B:true,C:true,D:false}},
  metrics:{m1:0.08,m5:0.05,m10:0.03,m20:0.01,trust_ratio:0,trust_days:0,broker_days:1},
  direction_conditions:{A:true,B:true,C:true,D:false}}

async function verify(browser, mobile, oldRule = false) {
  const context = await browser.newContext({viewport:mobile?{width:390,height:844}:{width:1400,height:900},hasTouch:mobile})
  try {
    const page = await context.newPage()
    page.setDefaultTimeout(6000)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    const ruleID = oldRule ? 1 : 2
    const items = oldRule ? [legacy] : cases
    await page.route('http://direction.test/**', async route => {
      const url = new URL(route.request().url())
      if (!url.pathname.startsWith('/api/v1/')) {
        const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
        return route.fulfill({path:path.join(dist,file)})
      }
      const endpoints = {
        'auth/status':{needs_setup:false}, 'auth/me':{user:{id:1,username:'fixture',role:'member',capabilities:{}}},
        overview:{date,stats:{last_date:date}}, rules:{items:[{id:ruleID}]},
        instruments:{items,date,rule_id:ruleID,total:items.length,page:1,page_size:50}, 'instruments/1101':stock,
      }
      await route.fulfill({json:endpoints[url.pathname.slice('/api/v1/'.length)] || {items:[]}})
    })
    await page.goto('http://direction.test/?date='+date+'&rule_id='+ruleID)
    const dialog = page.locator('.direction-dialog[open]')
    const trigger = page.getByRole('button',{name:/台泥（1101）短線方向/})
    for (const [i, name] of ['個股研究','市場篩選','自選股'].entries()) {
      const nav = page.getByRole('button',{name,exact:true})
      if (mobile && !await nav.isVisible()) await page.getByRole('button',{name:'展開選單'}).click()
      await nav.click()
      await page.getByRole('heading',{name,exact:true}).waitFor()
      if (mobile) await trigger.tap()
      else if (i===0) await trigger.click()
      else await trigger.press(i===1?'Enter':'Space')
      await dialog.waitFor()
      assert.equal(await page.locator('.workbench').count(),0)
      assert.match(await dialog.locator('header').innerText(),new RegExp(date+' · 規則 #'+ruleID))
      assert.deepEqual(await dialog.locator('.direction-result').allTextContents(),oldRule?
        ['TRUE','TRUE','TRUE','FALSE']:['FALSE','FALSE','FALSE','TRUE'])
      const formulas = await dialog.locator('.direction-formula').allTextContents()
      assert.equal(formulas[0], '主1、主5、主10、主20' + (oldRule ? '8% ＞ 5% ＞ 3% ＞ 1%' : '−8,213 ＞ −1,129 ＞ 4,438 ＞ 68,741 張'))
      assert.match(formulas[1],oldRule?/主買天 1 > 0 或投買天 0 > 0/:/主買天 −1 > 0 或投買天 −4 > 0/)
      assert.match(formulas[2],oldRule?/0% ≥ 2.5% 或 0% = 0%/:/−1.3358% ≥ 2% 或 −1.3358% = 0%/)
      assert.ok(formulas[3].includes('=AND([@主1]<[@主5], [@主5]<[@主10], [@主10]<[@主20])'))
      assert.ok(formulas[3].includes(oldRule ? 'AND(8% < 5%, 5% < 3%, 3% < 1%)' : 'AND(−8,213 < −1,129, −1,129 < 4,438, 4,438 < 68,741)'))
      assert.match(await dialog.locator('footer').innerText(),oldRule?/A=TRUE、B=TRUE、C=TRUE/:/A=FALSE、B=FALSE、C=FALSE、D=TRUE/)
      if (mobile) {
        const label = await dialog.locator('dt').first().boundingBox()
        const formula = await dialog.locator('.direction-formula').first().boundingBox()
        assert.ok(formula.y >= label.y+label.height && formula.x+formula.width <= 390)
      }
      if (i===0) await dialog.getByRole('button',{name:'關閉短線方向明細'}).click()
      else if (i===1) await page.keyboard.press('Escape')
      else if (mobile) await page.touchscreen.tap(2,2)
      else await page.mouse.click(2,2)
      await dialog.waitFor({state:'detached'})
      assert.ok(await trigger.evaluate(el=>document.activeElement===el))
      const headers = await page.locator('.stock-table thead th').allTextContents()
      assert.equal(headers[headers.indexOf('短線方向')+1], '%短線方向')
      const percent = page.getByRole('button',{name:/台泥（1101）%短線方向/})
      if (mobile) await percent.tap()
      else await percent.press('Enter')
      await dialog.waitFor()
      assert.equal(await dialog.locator('h2').innerText(), '台泥（1101）%短線方向')
      assert.match(await dialog.locator('.direction-formula').first().innerText(),
        oldRule ? /8% ＞ 5% ＞ 3% ＞ 1%/ : /−3% ＞ −2% ＞ −2% ＞ −4%/)
      assert.deepEqual(await dialog.locator('.direction-result').allTextContents(),oldRule ?
        ['TRUE','TRUE','TRUE','FALSE'] : ['FALSE','FALSE','FALSE','FALSE'])
      assert.match(await dialog.locator('footer').innerText(),oldRule ? /判定為偏多/ : /判定為無方向/)
      await dialog.getByRole('button',{name:'關閉%短線方向明細'}).click()
      await dialog.waitFor({state:'detached'})
      assert.ok(await percent.evaluate(el=>document.activeElement===el))
    }
    if (!oldRule) {
      for (const [name, want] of [['臨界值','1.999999% ≥ 2%'],['恰達門檻','2% ≥ 2%'],['缺檔','缺少主5區間淨張數'],['測試基金','ETF不適用']]) {
        await page.getByRole('button',{name:new RegExp(name+'（[0-9]+）短線方向')}).click()
        await dialog.waitFor()
        assert.ok((await dialog.innerText()).includes(want))
        if (name==='臨界值') assert.match(await dialog.locator('footer').innerText(),/偏多、偏空條件皆未成立/)
        if (name==='恰達門檻') assert.equal(await dialog.locator('.direction-result').nth(2).innerText(),'TRUE')
        if (name==='缺檔') {
          assert.deepEqual(await dialog.locator('.direction-result').allTextContents(),Array(4).fill('未判定'))
          assert.ok(!(await dialog.innerText()).includes('5日投信股本比例'))
        }
        await page.keyboard.press('Escape')
      }
    }
    await page.getByText('台泥',{exact:true}).first().click()
    await page.locator('.workbench').waitFor()
    assert.equal(await dialog.count(),0)
    assert.deepEqual(errors,[])
  } finally { await context.close() }
}

async function main() {
  const browser = await chromium.launch({executablePath:process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  try {
    await verify(browser,false)
    await verify(browser,true)
    await verify(browser,false,true)
    console.log('Direction dialog passed on all three pages, with desktop, touch, keyboard and legacy rules.')
  } finally { await browser.close() }
}
main().catch(e=>{console.error(e);process.exitCode=1})
