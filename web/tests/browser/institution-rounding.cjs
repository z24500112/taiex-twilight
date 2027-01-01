// A phone has a page of its own (stock-phone.cjs): 700 is the computer's at its narrowest.
const {chromium}=require('playwright');const assert=require('node:assert/strict');const fs=require('node:fs');
(async()=>{
 const b=await chromium.launch({headless:true,executablePath:'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'}),p=await b.newPage({viewport:{width:1440,height:1000}});
 let calls=0;const errors=[];p.on('request',r=>{if(/indicators\/.*\/history/.test(r.url()))calls++});p.on('pageerror',e=>errors.push(e.message));
 try{
  await p.goto('http://127.0.0.1:8081/__qa/enter');const plot=p.getByTestId('candle-plot');await plot.waitFor();
  const foreign=p.getByTestId('chip-history-foreign'),trust=p.getByTestId('chip-history-trust');
  const value=(locator,n)=>locator.locator('.chip-window').nth(n).locator('strong').first();
  for(const panel of [foreign,trust])assert.equal(await panel.getByRole('button',{name:'原始股數精算'}).getAttribute('class'),'selected')
  await p.waitForFunction(()=>document.querySelector('[data-testid="chip-history-foreign"] .chip-window:nth-child(2) strong')?.textContent.trim()==='+5 張');
  assert.match(await value(trust,1).innerText(),/−4/);
  await plot.scrollIntoViewIfNeeded();const rect=await plot.boundingBox();await p.mouse.click(rect.x+rect.width*.8,rect.y+rect.height*.4);
  const selected=await p.locator('.candle-info').getAttribute('data-selected-date');
  await foreign.getByRole('button',{name:'每日整張累計',exact:true}).click();
  await p.waitForFunction(()=>document.querySelector('[data-testid="chip-history-foreign"] .chip-window:nth-child(2) strong')?.textContent.trim()==='+5 張');
  assert.match(await value(trust,1).innerText(),/−4/);assert.equal(await p.locator('.candle-info').getAttribute('data-selected-date'),selected);
  await trust.getByRole('button',{name:'每日整張累計',exact:true}).click();
  await p.waitForFunction(()=>document.querySelector('[data-testid="chip-history-trust"] .chip-window:nth-child(2) strong')?.textContent.includes('−5'));
  await foreign.getByRole('button',{name:'原始股數精算',exact:true}).click();
  await p.waitForFunction(()=>document.querySelector('[data-testid="chip-history-foreign"] .chip-window:nth-child(2) strong')?.textContent.includes('+5'));
  assert.match(await value(trust,1).innerText(),/5/);
  const out=process.env.CHART_QA_OUTPUT||'reports';
  const snapshot={foreign:await foreign.innerText(),trust:await trust.innerText(),selected};
  await foreign.scrollIntoViewIfNeeded();await p.screenshot({path:out+'/institution-rounding-desktop.png'});
  await p.setViewportSize({width:700,height:844});await foreign.scrollIntoViewIfNeeded();await p.screenshot({path:out+'/institution-rounding-mobile.png'});
  const overflow=await p.evaluate(()=>[...document.querySelectorAll('.workbench,.workbench-center,.chip-history-readout')].some(e=>e.scrollWidth>e.clientWidth+2));assert.equal(overflow,false);
  const before=calls;await plot.scrollIntoViewIfNeeded();const small=await plot.boundingBox();for(const k of [.3,.5,.7])await p.mouse.move(small.x+small.width*k,small.y+small.height*.3);
  await p.waitForTimeout(300);assert.equal(calls,before);assert.deepEqual(errors,[]);
  fs.writeFileSync(out+'/institution-rounding-ui.json',JSON.stringify({...snapshot,calls,overflow,errors},null,2));console.log('Independent rounding toggles, pin retention, no hover requests, desktop/mobile passed.');
 }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
