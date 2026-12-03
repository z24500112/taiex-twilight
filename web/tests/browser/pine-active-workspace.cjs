const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {expect} = require('playwright/test')
const {input,verified,sha} = require('./pine-taiwan-market.cjs')
const {fixture,readCapture} = require('./pine-taiwan-active-inputs.cjs')
const {routeInputMarkets} = require('./pine-enum-workspace.cjs')

async function verifyActiveWorkspace(browser,base,cookie,renderedBuild,observePriorBuild=false) {
  const raw=await input(fixture), spec=JSON.parse(raw), title='TW v6 conditional price settings'
  const source=(await verified(spec.source)).toString('utf8')
  const context=await browser.newContext({viewport:{width:1440,height:1000}})
  try {
    await context.addCookies(cookie)
    const page=await context.newPage(), errors=[]
    page.on('pageerror',e=>errors.push(e.message))
    await routeInputMarkets(page,spec)
    await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+spec.through)
    await page.getByRole('button',{name:'進階分析',exact:true}).click()
    const work=page.getByRole('dialog',{name:'進階分析'}), editor=work.getByRole('textbox',{name:'Pine Script 原始碼'})
    await editor.fill(source)
    await work.getByRole('button',{name:'套用到圖表'}).click()
    const study=work.locator('.pine-studies').getByText(title,{exact:true}).locator('..')
    const legend=work.locator('.pine-canvas').getByText(title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
    const dialog=page.locator('.vela-ind-dialog'), open=()=>study.getByRole('button',{name:'調整參數'}).click()
    const close=name=>dialog.getByRole('button',{name,exact:true}).click()
    const inputs=spec.fields.map(name=>dialog.getByLabel(name,{exact:true}))
    const [enable,basis,window,factor,fallback]=inputs
    const toggle=async(input,checked,keyboard=false)=>{
      await expect(input).toBeEnabled()
      if(await input.isChecked()!==checked){
        if(keyboard)await input.press('Space')
        else await input.locator('xpath=ancestor::label').click()
      }
      await expect(input).toBeChecked({checked})
    }
    const select=async(value)=>{await basis.click();await page.getByRole('option',{name:value,exact:true}).click()}
    const number=async(input,v)=>{await expect(input).toBeEnabled();await input.fill(String(v));await input.press('Tab')}
    const report={fixture,fixture_sha256:sha(raw),states:[],charts:[]}
    const inspect=async id=>{
      const expected=spec.dialog.find(s=>s.id===id)
      const view=async()=>({
        id,values:await Promise.all([enable.isChecked(),basis.innerText(),window.inputValue().then(Number),
          factor.inputValue().then(Number),fallback.isChecked(),inputs[5].inputValue().then(Number)]),
        enabled:await Promise.all(inputs.map(i=>i.isEnabled())),
      })
      if(observePriorBuild)await expect.poll(async()=>(await view()).values,{timeout:10000,message:id}).toEqual(expected.values)
      else await expect.poll(view,{timeout:10000,message:id}).toEqual(expected)
      report.states.push(await view())
    }
    const chart=async id=>{
      const ref=spec.captures.find(c=>c.id===id)
      const expected=(await readCapture(spec,ref)).at(-1).values.map(n=>n===null?null:Number(n.toFixed(4)))
      const values=async()=>(await legend.allTextContents()).map(v=>v.trim()==='∅'?null:Number(v.replaceAll(',','').replace('−','-')))
      await expect.poll(values,{timeout:15000,message:id}).toEqual(expected)
      assert.equal(await editor.inputValue(),source)
      report.charts.push({id,csv_sha256:ref.csv_sha256,values:await values()})
    }
    await chart('default-2330-1D')
    await open()
    await inspect('default')
    await toggle(enable,true)
    await inspect('filter-on-settled')
    await select('High-low range')
    await inspect('range')
    await number(window,2)
    await inspect('below-threshold')
    await number(window,4)
    await number(factor,2.5)
    await inspect('edited')
    await toggle(enable,false)
    await toggle(fallback,false,true)
    await inspect('locked-with-edits')
    await close('取消')
    await open()
    await inspect('default-confirmed')
    await toggle(fallback,false)
    await toggle(enable,true,true)
    await select('High-low range')
    await number(window,4)
    await number(factor,2.5)
    await inspect('apply-enabled')
    await close('確定')
    await chart('enabled-2330-1D')
    await open()
    await toggle(enable,false)
    await toggle(fallback,true)
    await inspect('locked-saved')
    await close('確定')
    await chart('locked-2330-1D')
    await open()
    await toggle(enable,true)
    await inspect('unlocked-saved')
    await close('取消')
    await chart('after-reopen-cancel-2330-1D')
    await open()
    await inspect('after-reopen-cancel')
    await dialog.getByRole('button',{name:'恢復預設值',exact:true}).click()
    await inspect('after-reset')
    await close('確定')
    await chart('reset-2330-1D')
    Object.assign(report,await renderedBuild(page))
    assert.deepEqual(errors,[])
    if(process.env.PINE_ACTIVE_RECEIPT)await writeFile(process.env.PINE_ACTIVE_RECEIPT,JSON.stringify(report)+'\n')
    console.log('Taiwan v6 input activity:',report.states.length,'settings states and',report.charts.length,'stock-chart readings')
  } finally { await context.close() }
}
module.exports={verifyActiveWorkspace}
