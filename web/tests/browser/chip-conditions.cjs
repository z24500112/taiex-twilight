const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs');
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHART_QA_CHROME||'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'});
 const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[],report={};
 page.on('pageerror',e=>errors.push(e.message));
 try{
  await page.goto('http://127.0.0.1:8081/__qa/enter');await page.getByTestId('candle-plot').waitFor();
  await page.goto('http://127.0.0.1:8081/');
  await page.getByRole('button',{name:'快速選股',exact:true}).click();
  const editor=page.locator('.screener-editor');await editor.waitFor();
  const root=editor.locator('.condition-editor > .condition-group');
  const options=await root.getByLabel('欄位或常數').first().locator('option').evaluateAll(els=>els.map(e=>({id:e.value,text:e.textContent})));
  const chips=options.filter(o=>/^(foreign|trust|broker)_(net_lots|capital)(1|5|10|20)$/.test(o.id));
  assert.equal(chips.length,24);assert.equal(new Set(chips.map(o=>o.id)).size,24);
  async function leaf(node,field,value){await node.getByLabel('欄位或常數').nth(0).selectOption(field);await node.getByLabel('比較方式').selectOption('gte');await node.getByLabel('欄位或常數').nth(1).selectOption('$constant');await node.getByLabel('比較值',{exact:true}).fill(String(value));}
  await leaf(root.locator('.is-leaf').first(),'foreign_net_lots5',-10);
  await root.locator(':scope > .condition-children > .condition-actions').getByRole('button',{name:'＋新增群組',exact:true}).click();
  const inner=root.locator('.is-group').first();await inner.getByLabel('群組關係').first().selectOption('or');
  await leaf(inner.locator('.is-leaf').first(),'trust_capital10',.1);
  await inner.getByRole('button',{name:'＋新增條件',exact:true}).click();
  await leaf(inner.locator('.is-leaf').nth(1),'broker_capital20',.2);
  await root.getByLabel('群組關係').first().selectOption('or');assert.equal(await root.locator('.is-leaf').count(),3);
  await root.getByLabel('群組關係').first().selectOption('and');
  await editor.getByLabel('指定代號（逗號或空格分隔）',{exact:true}).fill('2330');
  const saved=page.waitForResponse(r=>r.url().endsWith('/api/v1/screeners')&&r.request().method()==='POST');
  await editor.getByRole('button',{name:'保存範本',exact:true}).click();const response=await saved;assert.equal(response.status(),200);
  const payload=response.request().postDataJSON().definition;
  assert.equal(payload.condition.children[1].op,'or');assert.equal(payload.condition.children[1].children[0].right.value,.001);assert.equal(payload.condition.children[1].children[1].right.value,.002);
  await editor.getByRole('button',{name:'開始選股',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('.screening-values')?.textContent.includes('外資'));
  await page.getByRole('button',{name:'逐條判斷',exact:true}).click();
  const detail=page.locator('.screening-explanation');assert.ok((await detail.innerText()).includes('符合'));
  assert.match(await detail.innerText(),/籌碼截止/);
  report.screening={conditions:payload.condition,fields:chips.length,detail:await detail.innerText()};
  await page.getByRole('dialog').getByRole('button',{name:'關閉明細'}).click();
  await root.scrollIntoViewIfNeeded();await page.screenshot({path:'reports/20261111-chip-conditions-desktop.png'});
  await page.setViewportSize({width:390,height:844});await root.scrollIntoViewIfNeeded();
  const width=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth}));assert.ok(width.scroll<=width.width+1);report.mobile=width;
  await page.screenshot({path:'reports/20261111-chip-conditions-mobile.png'});
  await page.setViewportSize({width:1440,height:1000});
  await page.getByText('與策略研究互通',{exact:true}).click();
  await page.getByRole('button',{name:'複製成策略草稿',exact:true}).click();
  await page.getByRole('button',{name:'查看條件值',exact:true}).waitFor();
  await page.getByLabel('預覽股票',{exact:true}).fill('2330');
  const previewResponse=page.waitForResponse(r=>r.url().endsWith('/api/v1/strategies/preview'));
  await page.getByRole('button',{name:'查看條件值',exact:true}).click();const preview=await (await previewResponse).json();
  assert.equal(preview.entry.result,true);assert.equal(preview.values.foreign_net_lots5,-10);assert.equal(preview.values.trust_capital10,.001);report.previewDate=preview.date;
  assert.deepEqual(errors,[]);report.errors=errors;
  fs.writeFileSync('reports/20261111-chip-conditions-ui-qa.json',JSON.stringify(report,null,2));console.log(JSON.stringify({fields:chips.length,mobile:width,previewDate:preview.date,errors}));
 }catch(e){await page.screenshot({path:'reports/20261111-chip-conditions-failure.png'});console.error(e);console.error((await page.locator('body').innerText()).slice(-3000));process.exitCode=1}
 finally{await browser.close()}
})();
