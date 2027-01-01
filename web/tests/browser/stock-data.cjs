// A phone has a page of its own (stock-phone.cjs): 700 is the computer's at its narrowest.
const {chromium}=require('C:/Users/User/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/index.js');
const assert=require('node:assert/strict'),fs=require('node:fs');
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe'});
 const page=await browser.newPage({baseURL:'http://127.0.0.1:8081',viewport:{width:1440,height:1000}}),errors=[],bad=[],report={};
 page.on('pageerror',e=>errors.push(e.message));page.on('response',r=>{if(r.url().includes('/stock-data/')&&r.status()>=400)bad.push([r.status(),r.url()])});
 try{
 await page.goto('http://127.0.0.1:8081/__qa/enter');await page.getByTestId('candle-plot').waitFor();
 const tabs=page.locator('.workbench-content-tabs'),section=page.locator('.stock-data-section');
 async function tab(name){await tabs.getByRole('button',{name,exact:true}).click();await page.getByLabel('個股資料集').waitFor();await section.scrollIntoViewIfNeeded();}
 async function dataset(id){const response=page.waitForResponse(r=>r.url().includes('/stock-data/')&&r.url().includes(id)&&r.url().includes('view=summary'));await page.getByLabel('個股資料集').selectOption(id);const r=await response;assert.equal(r.status(),200);return r.json();}
 await tab('法人籌碼');await page.getByRole('img',{name:'三大法人每日淨買賣超同步比較圖'}).waitFor();
 const cards=section.locator('.data-summary-cards article');assert.equal(await cards.count(),4);
 assert.match(await cards.nth(2).innerText(),/0\s*張/);
 await page.getByLabel('資料期間').selectOption('5y');
 const summary=await page.request.get('/api/v1/stock-data/2330/TaiwanStockInstitutionalInvestorsBuySell?view=summary&start=2021-01-01&end=2026-11-11');const data=await summary.json();assert.ok(data.series.length>100);assert.ok(data.missing_days>0);report.institutionDays=data.series.length;
 await page.getByRole('button',{name:'展開每日法人明細',exact:true}).click();await section.locator('.institution-daily-table tbody tr').first().waitFor();assert.equal(await section.locator('.institution-daily-table tbody tr').count(),25);
 await section.getByRole('button',{name:'買賣明細',exact:true}).first().click();await section.locator('.actor-evidence table').waitFor();assert.match(await section.locator('.actor-evidence').innerText(),/外資自營商/);
 await page.getByRole('button',{name:'收合每日法人明細',exact:true}).click();
 await section.evaluate(el=>{const c=el.closest('.workbench-center'),tabs=c.querySelector('.workbench-content-tabs');c.scrollTop+=el.getBoundingClientRect().top-c.getBoundingClientRect().top-tabs.getBoundingClientRect().height-10});await page.screenshot({path:'reports/20261111-stock-data-desktop.png'});
 const compare=page.getByRole('img',{name:'三大法人每日淨買賣超同步比較圖'});await compare.scrollIntoViewIfNeeded();const box=await compare.boundingBox();let shared='';for(const y of [75,220,365]){await page.mouse.move(box.x+box.width*.6,box.y+y);await page.waitForTimeout(100);const selected=await section.locator('.data-comparison-title>span').innerText();assert.match(selected,/202[56]-/);if(shared)assert.equal(selected,shared);shared=selected;}report.syncedInstitutionDate=shared;await page.mouse.move(0,0);
 const all=[];for(const name of ['法人籌碼','主力／分點','財務營收','行情估值','股利事件','更多資料']){await tab(name);all.push(...await page.getByLabel('個股資料集').locator('option').evaluateAll(es=>es.map(e=>e.value)));}
 const catalog=await (await page.request.get('/api/v1/datasets')).json();assert.equal(all.length,catalog.items.length);assert.equal(new Set(all).size,all.length);report.uniqueDatasetEntries=all.length;
 await tab('法人籌碼');assert.equal(await page.getByLabel('資料期間').inputValue(),'5y');
 await tab('主力／分點');const ranking=await dataset('TaiwanStockTradingDailyReport');assert.ok(ranking.total>100);assert.equal(ranking.ranking.length,20);await page.getByRole('img',{name:'買超前十名',exact:true}).waitFor();await page.getByLabel('分點排名選擇').selectOption('AB02');await page.getByLabel('券商分點代號').inputValue().then(v=>assert.equal(v,'AB02'));
 await tab('財務營收');await page.getByRole('img',{name:'完整區間月營收與成長率',exact:true}).waitFor();await dataset('TaiwanStockFinancialStatements');await section.locator('.financial-matrix tbody tr').first().waitFor();assert.equal(await section.locator('.financial-matrix tbody tr').count(),10);assert.ok(await section.locator('.financial-matrix thead th').count()>10);
 await page.getByRole('button',{name:/展開完整科目/}).click();assert.equal(await section.locator('.financial-matrix tbody tr').count(),12);
 await page.getByLabel('搜尋財報科目').fill('每股盈餘');await tab('行情估值');await page.getByRole('img',{name:'本益比／淨值比／殖利率完整區間趨勢'}).waitFor();await tab('財務營收');assert.equal(await page.getByLabel('個股資料集').inputValue(),'TaiwanStockFinancialStatements');assert.equal(await page.getByLabel('搜尋財報科目').inputValue(),'每股盈餘');
 await page.getByLabel('搜尋財報科目').fill('');await section.scrollIntoViewIfNeeded();await page.screenshot({path:'reports/20261111-stock-finance-desktop.png'});
 await tab('股利事件');await section.locator('.data-event-timeline article').first().waitFor();assert.match(await section.innerText(),/5.5/);
 await tab('更多資料');await section.locator('.data-event-timeline article').first().waitFor();assert.match(await section.innerText(),/2330/);
 await dataset('TaiwanStockIndustryChain');assert.match(await section.innerText(),/晶圓製造/);
 await dataset('TaiwanStockTotalReturnIndex');assert.match(await section.innerText(),/市場整體資訊，非此個股/);
 // All remaining dataset routes must remain accessible, even when no fixture exists.
 for(const d of catalog.items){const res=await page.request.get('/api/v1/stock-data/2330/'+d.id+'?view=summary&start=2026-01-01&end=2026-11-11');assert.equal(res.status(),200,d.id+': '+await res.text());}
 await tab('法人籌碼');await page.getByLabel('資料期間').selectOption('3m');
 await page.getByLabel('研究分析日期').fill('2026-11-10');await page.waitForFunction(()=>document.querySelector('.data-status-line')?.textContent.includes('2026-11-10'));assert.equal(await page.getByLabel('資料迄日').inputValue(),'2026-11-10');report.analysisCutoff='2026-11-10';
 await page.setViewportSize({width:700,height:844});await section.evaluate(el=>{const c=el.closest('.workbench-center'),tabs=c.querySelector('.workbench-content-tabs');c.scrollTop+=el.getBoundingClientRect().top-c.getBoundingClientRect().top-tabs.getBoundingClientRect().height-10});await page.screenshot({path:'reports/20261111-stock-data-mobile.png'});
 for(const name of ['法人籌碼','主力／分點','財務營收','行情估值','股利事件','更多資料']){await tab(name);const widths=await page.evaluate(()=>{const c=document.querySelector('.workbench-center');return {viewport:innerWidth,body:document.documentElement.scrollWidth,width:c.clientWidth,scroll:c.scrollWidth}});assert.ok(widths.body<=widths.viewport+1,name+JSON.stringify(widths));assert.ok(widths.scroll<=widths.width+1,name+JSON.stringify(widths));}
 await tab('財務營收');await section.scrollIntoViewIfNeeded();await page.screenshot({path:'reports/20261111-stock-finance-mobile.png'});
 assert.deepEqual(errors,[]);assert.deepEqual(bad,[]);report.errors=errors;report.responseFailures=bad;report.mobileWidth=700;
 fs.writeFileSync('reports/20261111-stock-data-ui-qa.json',JSON.stringify(report,null,2));console.log(JSON.stringify(report));
 }catch(e){await page.screenshot({path:'reports/20261111-stock-data-failure.png'});console.error(e);console.error((await page.locator('body').innerText()).slice(-3500));process.exitCode=1}finally{await browser.close()}
})();
