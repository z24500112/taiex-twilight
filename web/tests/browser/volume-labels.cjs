// A phone has a page of its own (stock-phone.cjs): 700 is the computer's at its narrowest.
const {ctrlWheel}=require('./ctrl-wheel.cjs')
const {chromium}=require('playwright');const assert=require('node:assert/strict');const fs=require('node:fs');
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'});
 const page=await browser.newPage({viewport:{width:1440,height:1050}}),errors=[],report={};let priceCalls=0,minuteCalls=0,correct60=false;
 page.on('pageerror',e=>errors.push(e.message));
 // Isolated chart fixture; exercise price-up / volume-down without touching stored market data.
 await page.route('**/api/v1/prices/2330?*',async route=>{
  const response=await route.fetch(),body=await response.json();priceCalls++;
  if(body.items?.length){const a=body.items,n=a.length;const fixture=JSON.parse(fs.readFileSync('testdata/chip-rounding-3324.json','utf8')).days;fixture.forEach((d,i)=>{if(a[n-fixture.length+i])a[n-fixture.length+i].volume=d.volume});}
  await route.fulfill({response,json:body});
 });
 await page.route('**/api/v1/realtime/candles/*',async route=>{
  if(!correct60||new URL(route.request().url()).searchParams.get('interval')!=='60')return route.continue();
  const response=await route.fetch(),body=await response.json();body.items=body.items.map(b=>({...b,missing:false,gap_before:false}));
  await route.fulfill({response,json:body});
 });
 page.on('request',r=>{if(r.url().includes('/realtime/candles/'))minuteCalls++});
 const range=()=>page.locator('.price-chart').evaluate(e=>({from:e.dataset.visibleFrom,to:e.dataset.visibleTo}));
 async function point(locator,f=.5,dy=.4){await locator.scrollIntoViewIfNeeded();const b=await locator.boundingBox();const bounds=await locator.evaluate(e=>{const p=e.closest('.price-chart,.intraday-chart-wrap');return {left:Number(p?.dataset.plotLeft||54),right:Number(p?.dataset.plotRight||65)}});return {x:b.x+bounds.left+(b.width-bounds.left-bounds.right)*f,y:b.y+Math.min(240,b.height)*dy};}
 async function hover(locator,f=.5,dy=.4){const p=await point(locator,f,dy);await page.mouse.move(p.x,p.y);await page.waitForTimeout(80);return p;}
 async function brush(locator){const p=await point(locator,.25,.5),q=await point(locator,.65,.5);await page.mouse.move(p.x,p.y);await page.mouse.down();await page.mouse.move(q.x,q.y,{steps:8});await page.mouse.up();await page.waitForTimeout(100);}
 async function checkLabels(locator){
  const geometry=await locator.evaluate(el=>{const r=el.getBoundingClientRect();return {width:r.width,height:r.height,labels:[...el.querySelectorAll('[data-testid="volume-percent-labels"] text')].map(e=>{const b=e.getBoundingClientRect();return {x:b.x-r.x,y:b.y-r.y,width:b.width,height:b.height,text:e.textContent}})}});
  for(const l of geometry.labels){assert.ok(l.x>=-1&&l.x+l.width<=geometry.width+1&&l.y>=-1&&l.y+l.height<=geometry.height+1,JSON.stringify(l))}
  for(let i=1;i<geometry.labels.length;i++){const a=geometry.labels[i-1],b=geometry.labels[i];assert.ok(a.x+a.width<=b.x+1,'overlapping percentages')}
 }
 const overflow=()=>page.evaluate(()=>({document:document.documentElement.scrollWidth,width:innerWidth,center:document.querySelector('.workbench-center').clientWidth,scroll:document.querySelector('.workbench-center').scrollWidth}));
 try{
  await page.goto('http://127.0.0.1:8081/__qa/enter');const plot=page.getByTestId('candle-plot');await plot.waitFor();
  await page.getByLabel('五期均量百分比（主圖）',{exact:true}).check();await page.waitForTimeout(300);
  assert.equal(await page.getByTestId('volume-plot').count(),1);assert.equal(await page.locator('.technical-subpanel').filter({hasText:'五期均量百分比'}).count(),0);
  const bars=page.getByTestId('volume-plot').locator('rect');assert.equal(await bars.last().getAttribute('data-tone'),'down');assert.equal(await bars.last().getAttribute('fill'),'#62c7aa');
  assert.equal(await page.getByTestId('volume-percent-labels').locator('text[data-selected="true"]').textContent(),'97%');
  assert.equal(await page.getByTestId('volume-ma5').count(),1);assert.equal(await page.getByTestId('volume-ma20').count(),1);
  const labels=()=>plot.locator('text[fill="#7e8da2"]').allTextContents(),beforeLabels=await labels(),beforeRange=await range();
  await page.getByLabel('五期均量百分比（主圖）',{exact:true}).uncheck();assert.equal(await page.getByTestId('volume-ratio-overlay').count(),0);assert.deepEqual(await labels(),beforeLabels);assert.deepEqual(await range(),beforeRange);
  await page.getByLabel('五期均量百分比（主圖）',{exact:true}).check();assert.deepEqual(await labels(),beforeLabels);
  const volume=page.getByTestId('volume-plot');const at=await hover(volume,.7);await page.mouse.click(at.x,at.y);const fixed=await page.locator('.candle-info').getAttribute('data-selected-date');
  const calls=priceCalls;
  for(const label of ['互動 K 線圖','成交量（張）','外資買賣超','投信買賣超','主力買賣超','KD','MACD']){
   const target=page.locator(`svg[aria-label^="${label}"]`).first();await hover(target,.3);
   assert.equal(await page.locator('.candle-info').getAttribute('data-selected-date'),fixed);
   await hover(plot,.7);assert.equal(await page.locator('.candle-info').getAttribute('data-selected-date'),fixed);
   const geometry=await page.evaluate(()=>{const a=document.querySelector('.candle-crosshair line'),b=document.querySelector('.combined-volume-plot line[stroke="#9aabc5"]');return [Number(a?.getAttribute('x1')),Number(b?.getAttribute('x1'))]});assert.equal(geometry[0],geometry[1]);
  }
  assert.equal(priceCalls,calls,'cursor should not fetch');
  report.tooltip=await page.getByTestId('candle-tooltip').evaluate(e=>({height:e.clientHeight,content:e.scrollHeight,text:e.textContent}));assert.ok(report.tooltip.content<=report.tooltip.height+1,'main tooltip text clipped');
  await plot.focus();await page.keyboard.press('Escape');await brush(plot);const brushed=await range();assert.notDeepEqual(brushed,beforeRange);
  const wheel=await hover(plot,.5);await ctrlWheel(page,-120);await page.waitForTimeout(200);assert.notDeepEqual(await range(),brushed);
  await page.locator('.price-chart').getByRole('button',{name:'返回上一範圍',exact:true}).click();assert.deepEqual(await range(),brushed);
  await page.getByRole('button',{name:'6M',exact:true}).click();
  await page.getByTestId('candle-plot').scrollIntoViewIfNeeded();await page.screenshot({path:'reports/20261112-volume-label-day-desktop.png'});
  report.day={initialLastBarTone:'down',visibleLastBarTone:await bars.last().getAttribute('data-tone'),labels:beforeLabels,brushed,requests:priceCalls};
  for(const width of [1440,700]){
   await page.setViewportSize({width,height:width===700?844:1050});
   await page.getByRole('button',{name:'分時／分鐘 K',exact:true}).click();
   report['minutes'+width]=[];
   for(const interval of [1,5,10,15,30,60]){
    await page.getByRole('button',{name:interval+' 分',exact:true}).click();const minute=page.getByTestId('minute-chart');await minute.waitFor();await page.waitForTimeout(300);
    await page.getByLabel('五期均量百分比（主圖）',{exact:true}).check();
    assert.equal(await page.locator('.technical-subpanel').filter({hasText:'五期均量百分比'}).count(),0);
    const volumeLabels=page.getByTestId('minute-volume-labels');if(interval===60){assert.equal(await volumeLabels.locator('text').count(),0);assert.match(await page.locator('.minute-volume-readout').innerText(),/未滿5根/)}else assert.ok(await volumeLabels.locator('text').count()>0);await checkLabels(volumeLabels);
    assert.match(await page.locator('.minute-volume-readout').innerText(),/均5/);assert.match(await page.locator('.minute-volume-readout').innerText(),/均20/);
    const geometry=await minute.evaluate(e=>{const r=e.getBoundingClientRect(),nav=e.querySelector('.minute-navigation-controls').getBoundingClientRect(),info=e.querySelector('.minute-volume-readout').getBoundingClientRect();return {width:r.width,scroll:e.scrollWidth,navBottom:nav.bottom-r.top,infoTop:info.top-r.top,infoBottom:info.bottom-r.top,plotTop:Number(e.dataset.volumeTop),height:r.height}});
    assert.ok(geometry.scroll<=geometry.width+1&&geometry.navBottom<=geometry.infoTop&&geometry.infoBottom<=geometry.plotTop);
    const start=await minute.getAttribute('data-visible-from');await brush(minute);assert.ok(await minute.getAttribute('data-visible-from')>=start);
    const p=await hover(minute,.5,.5);await ctrlWheel(page,-100);await page.waitForTimeout(200);
    const kd=page.locator('svg[aria-label^="KD，"]').first(),kp=await hover(kd,.55);await page.mouse.click(kp.x,kp.y);const fixedInfo=await page.locator('.minute-info').innerText();assert.match(fixedInfo,/已固定/);
    for(const label of ['KD','MACD']){await hover(page.locator(`svg[aria-label^="${label}，"]`).first(),.4);await hover(minute,.6,.4);assert.equal(await page.locator('.minute-info').innerText(),fixedInfo);}
    await minute.scrollIntoViewIfNeeded();const box=await minute.boundingBox();await page.mouse.move(box.x+geometry.width*.55,box.y+geometry.plotTop+30);assert.equal(await page.locator('.minute-info').innerText(),fixedInfo);
    const cursor=await minute.locator('.minute-sync-cursor.price').evaluate(e=>e.style.left);assert.equal(await minute.locator('.minute-sync-cursor.volume').evaluate(e=>e.style.left),cursor);
    await minute.focus();await page.keyboard.press('Escape');assert.doesNotMatch(await page.locator('.minute-info').innerText(),/已固定/);
    await page.getByLabel('五期均量百分比（主圖）',{exact:true}).uncheck();assert.equal(await minute.getAttribute('data-plot-left'),'12');assert.match(await page.locator('.minute-volume-readout').innerText(),/均20/);
    await page.getByLabel('五期均量百分比（主圖）',{exact:true}).check();assert.equal(await minute.getAttribute('data-plot-left'),'54');
    if(interval===1)await minute.screenshot({path:`reports/20261112-volume-label-minute1-${width}.png`});
    const bounds=await overflow();assert.ok(bounds.document<=width&&bounds.scroll<=bounds.center+1);report['minutes'+width].push({interval,geometry,bounds});
   }
   correct60=true;await page.getByRole('button',{name:'1 分',exact:true}).click();await page.waitForTimeout(150);await page.getByRole('button',{name:'60 分',exact:true}).click();await page.waitForFunction(()=>document.querySelectorAll('[data-testid="minute-volume-labels"] text').length>0);await checkLabels(page.getByTestId('minute-volume-labels'));correct60=false;
   await page.getByTestId('minute-chart').scrollIntoViewIfNeeded();await page.screenshot({path:`reports/20261112-volume-label-minute-${width}.png`});
   // Volume and percentage switches are independent; legacy line chart unaffected.
   await page.locator('.panel-layout-controls summary').click();const volumeToggle=page.locator('.panel-layout-controls').getByLabel('成交量',{exact:true});await volumeToggle.uncheck();assert.equal(await page.locator('.minute-volume-readout').count(),0);assert.equal(await page.getByTestId('minute-chart').getAttribute('data-volume-height'),'0');assert.equal(await page.locator('.volume-ratio-legend').count(),1);await volumeToggle.check();await page.locator('.panel-layout-controls summary').click();
   await page.getByRole('button',{name:'分時',exact:true}).click();assert.equal(await page.locator('.volume-ratio-legend').count(),0);assert.doesNotMatch(await page.locator('.minute-volume-readout').innerText(),/均20/);
   await page.getByRole('button',{name:'日 K',exact:true}).click();await plot.waitFor();
   await page.getByTestId('candle-plot').scrollIntoViewIfNeeded();await page.screenshot({path:`reports/20261112-volume-label-day-${width}.png`});
   await checkLabels(page.getByTestId('volume-plot'));const bounds=await overflow();assert.ok(bounds.document<=width&&bounds.scroll<=bounds.center+1);
  }
  await page.setViewportSize({width:1440,height:1050});await brush(plot);const held=await range();await page.mouse.move(0,0);await page.waitForTimeout(31000);assert.deepEqual(await range(),held,'refresh preserves range');
  report.errors=errors;assert.deepEqual(errors,[]);report.priceCalls=priceCalls;report.minuteCalls=minuteCalls;
  fs.writeFileSync('reports/20261112-volume-label-overlay-qa.json',JSON.stringify(report,null,2));console.log('Volume overlay, 7 periods, 1440/390px, cursor/pin/brush/wheel/refresh and independent preferences passed.');
 }catch(e){await page.screenshot({path:'reports/20261112-volume-label-qa-failure.png'});console.error(e);console.error((await page.locator('body').innerText()).slice(-4000));process.exitCode=1}finally{await browser.close()}
})();
