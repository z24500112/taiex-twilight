// Run against TestChartNavigationPreview, whose /__qa/enter opens 2330's daily K
// (TestSitePreview's opens the overview instead). Serve it first:
// CHART_PREVIEW=1 CHART_PREVIEW_ADDR=127.0.0.1:8081 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestChartNavigationPreview$' ./internal/httpapi, then from web/:
// node tests/browser/interval-evidence.cjs
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs');
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'});
 const page=await browser.newPage({viewport:{width:1440,height:1000}});
 let rankings=0;const errors=[];
 page.on('request',r=>{if(r.url().includes('/broker/ranking'))rankings++});
 page.on('pageerror',e=>errors.push(e.message));
 try{
  await page.goto('http://127.0.0.1:8081/__qa/enter');
  const chart=page.getByTestId('candle-plot');await chart.waitFor();
  const button=page.getByTestId('chip-history-broker').getByRole('button',{name:'前15名證據',exact:true}).first();
  await button.click();await page.locator('.broker-ranking-evidence tbody tr').first().waitFor();
  const heading=await page.locator('.broker-ranking-evidence h4').innerText(), before=rankings;
  await chart.scrollIntoViewIfNeeded();const b=await chart.boundingBox();
  for(const k of [.2,.4,.6,.8]){await page.mouse.move(b.x+b.width*k,b.y+b.height*.45);await page.waitForTimeout(100)}
  await page.waitForTimeout(300);
  assert.equal(rankings,before);assert.equal(await page.locator('.broker-ranking-evidence h4').innerText(),heading);
  const catalog=await (await page.request.get('http://127.0.0.1:8081/api/v1/rule-fields')).json();
  const fields=(catalog.items||catalog.fields||catalog).filter(x=>x.id.startsWith('broker_interval_'));
  // 區間主力: lots and capital, exact and 整張累計, for each chip period.
  const expected=[1,5,10,20,30].flatMap(n=>['lots','capital','whole_lots','whole_capital'].map(k=>`broker_interval_${k}${n}`)).sort();
  assert.deepEqual(fields.map(f=>f.id).sort(),expected);
  for(const f of fields)assert.ok(f.name.includes('區間'));
  assert.deepEqual(errors,[]);
  fs.writeFileSync('reports/20261111-interval-evidence-qa.json',JSON.stringify({heading,rankingRequests:rankings,fields,errors},null,2));
  console.log('Expanded ranking remains fixed; hover makes no requests; '+fields.length+' fields available.');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
