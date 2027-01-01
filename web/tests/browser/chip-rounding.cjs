// A phone has a page of its own (stock-phone.cjs): 700 is the computer's at its narrowest.
const {chromium}=require('playwright');const assert=require('node:assert/strict');const fs=require('node:fs');
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'});
 const page=await browser.newPage({viewport:{width:1440,height:1050}}),errors=[];let calls=0;
 page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(/indicators\/.*\/history/.test(r.url()))calls++});
 const foreign=page.getByTestId('chip-history-foreign'),trust=page.getByTestId('chip-history-trust'),broker=page.getByTestId('chip-history-broker');
 const value=(p)=>p.locator('[data-period="5"] strong').first();
 async function expectValue(p,text){await page.waitForFunction(({id,text})=>document.querySelector(`[data-testid="${id}"] [data-period="5"] strong`)?.textContent.trim()===text,{id:await p.getAttribute('data-testid'),text})}
 try{
  await page.goto('http://127.0.0.1:8081/__qa/enter');await page.getByTestId('candle-plot').waitFor();
  await expectValue(foreign,'+5 張');await expectValue(trust,'−4 張');await expectValue(broker,'+10 張');
  assert.equal(await broker.getByRole('button',{name:'每日整張累計',exact:true}).getAttribute('class'),'selected');
  await broker.locator('[data-period="5"]').getByRole('button',{name:'前15名證據'}).click();
  await broker.locator('.broker-ranking-evidence tbody tr').waitFor();
  assert.match(await broker.locator('.broker-ranking-evidence').innerText(),/每日成交量各自捨去/);
  await broker.getByRole('button',{name:'原始股數精算',exact:true}).click();await expectValue(broker,'+7.5 張');
  await page.waitForFunction(()=>document.querySelector('.broker-ranking-evidence tbody')?.textContent.includes('−2.5'));
  await broker.getByRole('button',{name:'每日排名累加',exact:true}).click();await expectValue(broker,'+5 張');
  assert.equal(await broker.locator('.broker-ranking-evidence').count(),0);
  await broker.getByRole('button',{name:'區間重新排名',exact:true}).click();await expectValue(broker,'+7.5 張');
  await broker.getByRole('button',{name:'每日整張累計',exact:true}).click();await expectValue(broker,'+10 張');
  await foreign.getByRole('button',{name:'每日整張累計',exact:true}).click();await expectValue(foreign,'+5 張');await expectValue(trust,'−4 張');
  await trust.getByRole('button',{name:'原始股數精算',exact:true}).click();await expectValue(trust,'−4 張');
  await foreign.getByRole('button',{name:'每日整張累計',exact:true}).click();await expectValue(foreign,'+5 張');
  const plot=page.getByTestId('candle-plot');await plot.scrollIntoViewIfNeeded();const r=await plot.boundingBox();await page.mouse.click(r.x+r.width*.65,r.y+r.height*.5);
  const pinned=await page.locator('.candle-info').getAttribute('data-selected-date');
  await trust.getByRole('button',{name:'每日整張累計',exact:true}).click();await expectValue(trust,'−5 張');assert.equal(await page.locator('.candle-info').getAttribute('data-selected-date'),pinned);
  await broker.scrollIntoViewIfNeeded();await page.screenshot({path:'reports/20261112-chip-rounding-desktop.png'});
  await page.setViewportSize({width:700,height:844});await broker.scrollIntoViewIfNeeded();await page.screenshot({path:'reports/20261112-chip-rounding-mobile.png'});
  const overflow=await page.evaluate(()=>[...document.querySelectorAll('.workbench,.workbench-center,.chip-history-readout')].some(e=>e.scrollWidth>e.clientWidth+2));assert.equal(overflow,false);
  const before=calls;await plot.scrollIntoViewIfNeeded();const small=await plot.boundingBox();for(const x of [.3,.5,.7])await page.mouse.move(small.x+small.width*x,small.y+small.height*.3);await page.waitForTimeout(200);assert.equal(calls,before);
  assert.deepEqual(errors,[]);fs.writeFileSync('reports/20261112-chip-rounding-ui.json',JSON.stringify({institutionDefault:'exact',brokerDefault:'daily_lots',period:5,foreign:await value(foreign).innerText(),trust:await value(trust).innerText(),broker:await value(broker).innerText(),pinned,overflow,calls,errors},null,2));
  console.log('Institution exact and broker whole-lot defaults, independent exact toggles, ranking evidence, legacy method, pin retention and 1440/390px passed.');
 }catch(e){await page.screenshot({path:'reports/20261112-chip-rounding-ui-failure.png'});throw e}finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
