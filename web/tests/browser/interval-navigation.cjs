// Run against TestChartNavigationPreview, whose /__qa/enter opens 2330's daily K
// (TestSitePreview's opens the overview instead). Serve it first:
// CHART_PREVIEW=1 CHART_PREVIEW_ADDR=127.0.0.1:8081 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestChartNavigationPreview$' ./internal/httpapi, then from web/:
// node tests/browser/interval-navigation.cjs
// A phone has a page of its own (stock-phone.cjs): 700 is the computer's at its narrowest.
const {ctrlWheel}=require('./ctrl-wheel.cjs')
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs');
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHART_QA_CHROME||'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'});
 const context=await browser.newContext({viewport:{width:1440,height:1000}}),page=await context.newPage();
 const errors=[];page.on('pageerror',e=>errors.push(e.stack));
 let chipRequests=0;page.on('request',r=>{if(/indicators\/.*\/history/.test(r.url()))chipRequests++});
 const report={};
 try{
  await page.goto('http://127.0.0.1:8081/__qa/enter');
  await page.getByTestId('candle-plot').waitFor();
  await page.waitForFunction(()=>document.querySelectorAll('.chip-window').length===15&&!document.querySelector('.chip-history-readout').textContent.includes('載入籌碼'));
  const plot=page.getByTestId('candle-plot'), chart=page.locator('.price-chart');
  const range=()=>chart.evaluate(el=>({from:el.dataset.visibleFrom,to:el.dataset.visibleTo,count:Number(el.querySelector('.history-visible-range small').textContent.match(/([\d,]+) 根/)[1].replaceAll(',',''))}));
  async function position(locator,x=.5,y=.45){await locator.scrollIntoViewIfNeeded();const b=await locator.boundingBox();const left=Number(await locator.evaluate(e=>e.closest('.price-chart,.intraday-chart-wrap')?.dataset.plotLeft||54));return {x:b.x+left+(b.width-left-65)*x,y:b.y+b.height*y};}
  async function drag(locator,delta){const p=await position(locator,.5,.25);await page.mouse.move(p.x,p.y);await page.mouse.down();await page.mouse.move(p.x+delta,p.y,{steps:12});await page.mouse.up();await page.waitForTimeout(250);}
  const dailyOrder=await page.evaluate(()=>{const plot=document.querySelector('.chart-canvas').getBoundingClientRect(),nav=document.querySelector('.history-scroll-controls').getBoundingClientRect(),volume=document.querySelector('.volume-strip').getBoundingClientRect();return {priceBottom:plot.bottom,navTop:nav.top,navBottom:nav.bottom,volumeTop:volume.top}});assert.ok(dailyOrder.priceBottom<=dailyOrder.navTop&&dailyOrder.navBottom<=dailyOrder.volumeTop);report.dailyOrder=dailyOrder;
  assert.equal(await page.getByTestId('volume-ratio-overlay').count(),1);
  assert.equal(await page.getByTestId('volume-plot').count(),1);
  assert.equal(await page.locator('.technical-subpanel').filter({hasText:'五期均量百分比'}).count(),0);
  const before=await range();await drag(plot,130);const after=await range();assert.ok(after.count<before.count);assert.ok(after.from>before.from);assert.ok(!(await page.locator('.candle-info').innerText()).includes('固定日期'));
  const p=await position(plot);await page.mouse.move(p.x,p.y);await ctrlWheel(page,-200);await page.waitForTimeout(350);
  const zoomed=await range();assert.ok(zoomed.count<after.count);await page.waitForTimeout(500);assert.equal((await range()).count,zoomed.count);
  await page.getByRole('button',{name:'6M',exact:true}).click();await page.waitForTimeout(150);assert.equal((await range()).count,126);
  await position(plot);let q=await position(plot,.4);await page.mouse.click(q.x,q.y);const fixed=await page.locator('.candle-info').getAttribute('data-selected-date');assert.match(await page.locator('.candle-info').innerText(),/固定日期/);
  const startCalls=chipRequests;
  for(const panel of ['成交量（張）','外資買賣超','投信買賣超','主力買賣超','KD','MACD']){
    
    const target=page.locator(`svg[aria-label^="${panel}，"]`).first();
    const at=await position(target,.7);await page.mouse.move(at.x,at.y);await page.waitForTimeout(70);
    assert.equal(await page.locator('.candle-info').getAttribute('data-selected-date'),fixed);
    const back=await position(plot,.6);await page.mouse.move(back.x,back.y);
    assert.equal(await page.locator('.candle-info').getAttribute('data-selected-date'),fixed);
  }
  assert.equal(chipRequests,startCalls,'hover made network requests');
  for(const [who,values] of [['foreign',[-2,-10,-20,-40]],['trust',[1,5,10,20]],['broker',[2,10,20,40]]]){
    const cards=page.getByTestId('chip-history-'+who).locator('.chip-window');
    for(let i=0;i<4;i++){const text=await cards.nth(i).innerText();assert.ok(text.includes(String(Math.abs(values[i]))),'period net lot text');assert.ok(text.includes('%'));}
  }
  await page.getByRole('button',{name:'6M',exact:true}).click();
  let single=await position(plot,.4);await page.mouse.move(single.x,single.y);await page.mouse.down();await page.mouse.move(single.x+7,single.y,{steps:4});await page.mouse.up();await page.waitForTimeout(250);
  assert.ok((await range()).count<=3);single=await position(plot,.25);await page.mouse.move(single.x,single.y);await page.mouse.down();await page.mouse.move(single.x+7,single.y,{steps:4});await page.mouse.up();await page.waitForTimeout(250);assert.equal((await range()).count,1);const tiny=await range();await page.waitForTimeout(31000);assert.deepEqual(await range(),tiny,'refresh expanded brushed range');
  await chart.getByRole('button',{name:'返回上一範圍',exact:true}).click();await chart.getByRole('button',{name:'返回上一範圍',exact:true}).click();assert.equal((await range()).count,126);
  const beforeCancel=await range(),cancelAt=await position(plot,.3);await page.mouse.move(cancelAt.x,cancelAt.y);await page.mouse.down();await page.mouse.move(cancelAt.x+100,cancelAt.y);await page.keyboard.press('Escape');await page.mouse.up();assert.deepEqual(await range(),beforeCancel);
  await page.getByRole('button',{name:'每日排名累加',exact:true}).click();await page.waitForFunction(()=>document.querySelector('[data-testid="chip-history-broker"] .chip-window:nth-child(2) strong')?.textContent.includes('5'));
  await page.getByRole('button',{name:'區間重新排名',exact:true}).click();await page.waitForFunction(()=>document.querySelector('[data-testid="chip-history-broker"] .chip-window:nth-child(2) strong')?.textContent.includes('10'));
  await page.getByTestId('chip-history-broker').getByRole('button',{name:'原始股數精算',exact:true}).click();await page.waitForFunction(()=>document.querySelector('[data-testid="chip-history-broker"] .chip-window:nth-child(2) strong')?.textContent.includes('7.5'));
  await page.getByTestId('chip-history-broker').getByRole('button',{name:'前15名證據',exact:true}).first().click();await page.locator('.broker-ranking-evidence tbody tr').first().waitFor();assert.match(await page.locator('.broker-ranking-evidence').innerText(),/驗收買方/);
  await page.getByTestId('chip-history-broker').getByRole('button',{name:'收合排名',exact:true}).click();
  report.daily={before,after,zoomed,fixed,chipRequests,tiny};
  await page.locator('.volume-strip').nth(1).scrollIntoViewIfNeeded();await page.screenshot({path:'reports/20261111-interval-chart-desktop.png'});
  await page.getByRole('button',{name:'分時／分鐘 K',exact:true}).click();
  for(const interval of [1,5,10,15,30,60]){
    await page.getByRole('button',{name:interval+' 分',exact:true}).click();
    const minute=page.getByTestId('minute-chart');await minute.waitFor();await page.waitForTimeout(300);
    const geometry=await minute.evaluate(el=>{const nav=el.querySelector('.minute-navigation-controls').getBoundingClientRect(),volume=el.querySelector('.minute-volume-readout').getBoundingClientRect(),rect=el.getBoundingClientRect();return {navTop:nav.top-rect.top,navBottom:nav.bottom-rect.top,volumeTop:volume.top-rect.top,height:rect.height}});assert.ok(geometry.navTop>265&&geometry.navBottom<=geometry.volumeTop);
    const initial=await minute.getAttribute('data-visible-from');await drag(minute,100);
    const shifted=await minute.getAttribute('data-visible-from');assert.ok(shifted>=initial,`${interval} minute brush`);
    const point=await position(minute,.5,.3);await page.mouse.move(point.x,point.y);await ctrlWheel(page,-200);await page.waitForTimeout(300);
    assert.ok(!(await page.locator('.minute-info').innerText()).includes('已固定'));
    const to=await minute.getAttribute('data-visible-to');const from=await minute.getAttribute('data-visible-from');
    assert.ok(to>=from);report['minute'+interval]={from,to};
    const kd=page.locator('svg[aria-label^="KD，"]').first(),at=await position(kd,.45);
    await page.mouse.click(at.x,at.y);await page.waitForTimeout(80);
    const pinnedText=await page.locator('.minute-info').innerText();assert.ok(await page.getByRole('button',{name:'取消固定',exact:true}).isVisible());
    for(const label of ['成交量','KD','MACD']){
      const target=label==='成交量'?minute:page.locator(`svg[aria-label^="${label}，"]`).first();
      const where=await position(target,.6,label==='成交量'?.8:.5);await page.mouse.move(where.x,where.y);
      const back=await position(minute,.4,.3);await page.mouse.move(back.x,back.y);
      assert.equal(await page.locator('.minute-info').innerText(),pinnedText);
    }
    await minute.focus();await page.keyboard.press('Escape');assert.ok(!(await page.locator('.minute-info').innerText()).includes('已固定'));
    if(interval===1){
      await page.mouse.move(0,0);const held=[await minute.getAttribute('data-visible-from'),await minute.getAttribute('data-visible-to')];
      await page.waitForTimeout(11000);
      assert.deepEqual([await minute.getAttribute('data-visible-from'),await minute.getAttribute('data-visible-to')],held,'refresh moved minute viewport');
    }
  }
  assert.equal(await page.locator('.chip-history-readout').count(),0);
  await page.setViewportSize({width:700,height:844});await page.getByRole('button',{name:'日 K',exact:true}).click();await plot.waitFor();
  await page.waitForTimeout(300);await page.locator('.volume-strip').nth(1).scrollIntoViewIfNeeded();
  const layout=await page.evaluate(()=>({document:document.documentElement.scrollWidth,width:innerWidth,center:document.querySelector('.workbench-center').clientWidth,scroll:document.querySelector('.workbench-center').scrollWidth,columns:getComputedStyle(document.querySelector('.chip-window-grid')).gridTemplateColumns}));
  assert.ok(layout.document<=700);assert.ok(layout.scroll<=layout.center+1);assert.equal(layout.columns.split(' ').length,5);
  await page.screenshot({path:'reports/20261111-interval-chart-mobile.png'});
  report.mobile=layout;
  await page.getByRole('button',{name:'分時／分鐘 K',exact:true}).click();
  report.minuteMobile=[];
  for(const interval of [1,5,10,15,30,60]){
    await page.getByRole('button',{name:interval+' 分',exact:true}).click();
    const minute=page.getByTestId('minute-chart');await minute.waitFor();await page.waitForTimeout(150);
    const bounds=await minute.evaluate(el=>{const nav=el.querySelector('.minute-navigation-controls').getBoundingClientRect(),volume=el.querySelector('.minute-volume-readout').getBoundingClientRect(),rect=el.getBoundingClientRect();return {width:el.clientWidth,scroll:el.scrollWidth,navLeft:nav.left-rect.left,navRight:nav.right-rect.left,navBottom:nav.bottom-rect.top,volumeTop:volume.top-rect.top}});
    assert.ok(bounds.scroll<=bounds.width+1&&bounds.navRight<=bounds.width&&bounds.navLeft>=0&&bounds.navBottom<=bounds.volumeTop);report.minuteMobile.push({interval,...bounds});
  }
  await page.getByTestId('minute-navigation-controls').scrollIntoViewIfNeeded();await page.screenshot({path:'reports/20261111-chip-conditions-minute-mobile.png'});
  await page.getByRole('button',{name:'分時',exact:true}).click();assert.equal(await page.getByTestId('minute-navigation-controls').count(),0);
  const phone=await browser.newContext({viewport:{width:700,height:844},isMobile:true,hasTouch:true}),touch=await phone.newPage();
  await touch.goto('http://127.0.0.1:8081/__qa/enter');const touchPlot=touch.getByTestId('candle-plot');await touchPlot.waitFor();await touchPlot.scrollIntoViewIfNeeded();
  const b=await touchPlot.boundingBox(),session=await phone.newCDPSession(touch);
  const touchEvent=(type,x,y)=>session.send('Input.dispatchTouchEvent',{type,touchPoints:type==='touchEnd'?[]:[{x,y}]});
  const old=await touch.locator('.price-chart').getAttribute('data-visible-from');
  await touchEvent('touchStart',b.x+b.width*.3,b.y+130);for(let i=1;i<=8;i++){await touchEvent('touchMove',b.x+b.width*.3+i*12,b.y+130);await touch.waitForTimeout(20)}await touchEvent('touchEnd');await touch.waitForTimeout(250);
  const moved=await touch.locator('.price-chart').getAttribute('data-visible-from');assert.ok(Date.parse(moved)-Date.parse(old)>20*86400000,'mobile brush must continue after capture transfers from SVG');
  const scrollBefore=await touch.locator('.workbench-center').evaluate(el=>el.scrollTop);
  await touchEvent('touchStart',b.x+150,b.y+200);for(let i=1;i<=8;i++){await touchEvent('touchMove',b.x+150,b.y+200-i*16);await touch.waitForTimeout(20)}await touchEvent('touchEnd');await touch.waitForTimeout(350);
  const scrollAfter=await touch.locator('.workbench-center').evaluate(el=>el.scrollTop);assert.ok(scrollAfter>scrollBefore,'mobile vertical scroll');
  report.touch={old,moved,scrollBefore,scrollAfter};await phone.close();
  report.errors=errors;assert.deepEqual(errors,[]);
  fs.writeFileSync('reports/20261111-interval-chart-qa.json',JSON.stringify(report,null,2));console.log(JSON.stringify(report));
 }catch(e){await page.screenshot({path:'reports/20261111-chart-qa-failure.png'});console.error(e);console.error((await page.locator('body').innerText()).slice(0,1800));process.exitCode=1}
 finally{await browser.close()}
})();
