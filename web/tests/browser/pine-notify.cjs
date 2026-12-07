// The Pine script notification page, end to end in a browser: a member makes
// a notification from a pasted v6 indicator, the server reads the texts the
// script can draw, the member ticks phrases, tries it on the first stocks,
// then runs the whole scope with mail. Against the fixture of the Go test
// TestPineNotifyPreview (internal/httpapi/pine_notify_preview_test.go), which
// runs the real Pine engine:
//
//   PINE_NOTIFY_PREVIEW=<web dist> PINE_SCREEN_DIST=<pine server files> TEST_DATABASE_URL=...
//     go test ./internal/httpapi -run '^TestPineNotifyPreview$' -count=1 -timeout 40m
//   node web/tests/browser/pine-notify.cjs [directory for screenshots]
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');

const base='http://127.0.0.1:8081';
const out=path.resolve(process.argv[2]||'tmp/pine-notify-qa');
const script=`//@version=6
indicator("收紅通知", overlay=true)
if close > open
    label.new(bar_index, high, "收紅\\n" + (close > close[1] ? "續漲" : "回跌"), tooltip="收盤高於開盤")
plotshape(close < open, "黑K", shape.triangledown, text="收黑")`;

(async()=>{
 fs.mkdirSync(out,{recursive:true});
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHART_QA_CHROME||'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'});
 const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[],report={};
 page.on('pageerror',e=>errors.push(e.message));
 page.on('dialog',dialog=>{report.dialogs=(report.dialogs||[]).concat(dialog.message());void dialog.accept()});
 try{
  await page.goto(base+'/__qa/enter');
  await page.getByRole('button',{name:'Pine 腳本通知',exact:true}).click();
  const editor=page.locator('.notify-editor');await editor.waitFor();
  assert.match(await page.locator('.page-heading h1').innerText(),/Pine 腳本通知/);
  // The service is up and has the engine: no warning.
  assert.equal(await page.locator('.notice.error').count(),0);
  assert.match(await editor.innerText(),/收件信箱：recovery@example\.com（已驗證）/);

  // A script that is not a v6 indicator cannot be saved.
  await editor.getByLabel('通知名稱').fill('收紅收黑');
  const source=editor.getByLabel('通知的 Pine Script 原始碼');
  await source.fill('//@version=5\nindicator("x")');
  const create=editor.getByRole('button',{name:'建立通知',exact:true});
  assert.equal(await create.isDisabled(),true);
  assert.match(await editor.locator('.notify-actions').innerText(),/只接受 \/\/@version=6 的指標/);
  await source.fill(script);
  await editor.getByLabel('指定代號（逗號或空格分隔；留空表示不限定）').fill('2330 2317');
  await editor.getByText('2 檔',{exact:false}).first().waitFor();
  await create.click();

  // The server reads the texts the script can draw on candles.
  const phrase=text=>editor.locator('.notify-phrase',{has:page.locator('.notify-phrase-text',{hasText:new RegExp('^'+text+'$')})});
  await phrase('收紅').waitFor({timeout:60_000});
  const phrases=await editor.locator('.notify-phrase-text').allInnerTexts();
  assert.deepEqual(phrases,['回跌','收紅','續漲','收黑']);
  assert.match(await phrase('收黑').innerText(),/圖形 · 第 5 行/);
  assert.match(await editor.innerText(),/從腳本找到 2 個會在 K 線上顯示文字的位置、4 個片語/);
  await page.screenshot({path:path.join(out,'analysis.png'),fullPage:true});

  // Tick two phrases and add a keyword of one's own.
  await phrase('收紅').locator('input').check();
  await phrase('收黑').locator('input').check();
  await editor.getByLabel('自訂關鍵字').fill('不會出現的字');
  await editor.getByRole('button',{name:'加入關鍵字',exact:true}).click();
  assert.match(await phrase('不會出現的字').innerText(),/自訂/);
  const saved=page.waitForResponse(r=>/\/api\/v1\/pine-notify\/rules\/\d+$/.test(r.url())&&r.request().method()==='PUT');
  await editor.getByRole('button',{name:'儲存',exact:true}).click();
  const body=(await saved).request().postDataJSON();
  assert.deepEqual(body.markers,['收紅','收黑','不會出現的字']);
  assert.deepEqual(body.universe.symbols,['2330','2317']);
  assert.equal(body.enabled,false);

  // A trial on the first stocks, without mail.
  await editor.getByRole('button',{name:/^抽樣試跑/}).click();
  const detail=editor.locator('.notify-detail');
  await detail.getByText('2 檔符合',{exact:false}).waitFor({timeout:120_000});
  const listed=await detail.locator('.notify-listed tbody tr').evaluateAll(rows=>rows.map(row=>[...row.cells].map(cell=>cell.innerText.trim())));
  assert.deepEqual(listed.map(row=>[row[0],row[1],row[4]]),[['2317','鴻海','收黑'],['2330','台積電','收紅']]);
  assert.match(listed[1][5],/收紅\n續漲/);
  assert.match(await detail.innerText(),/K 線上有文字 2 檔，列入通知 2 檔/);
  // What the run drew that no ticked phrase covers can be added from the list.
  await detail.getByText(/這次 K 線上出現的所有文字/).click();
  const drawn=await detail.locator('.notify-seen-list li').allInnerTexts();
  assert.equal(drawn.length,3);
  assert.ok(drawn.some(line=>/^＋\s*續漲/.test(line))&&drawn.some(line=>/^✓\s*收紅/.test(line)),drawn.join(' | '));
  report.trial={listed,drawn};
  await page.screenshot({path:path.join(out,'trial.png'),fullPage:true});

  // Switched on: it waits for the next day's import.
  await editor.getByRole('button',{name:'啟用通知',exact:true}).click();
  await editor.getByRole('button',{name:'停用通知',exact:true}).waitFor();
  assert.match(await editor.locator('.notify-actions').innerText(),/從下一次盤後匯入完成開始寄送/);
  assert.match(await page.locator('.strategy-list').innerText(),/已啟用 1／3 個/);

  // The whole scope with mail: the page asks first in its own dialog, then follows the run.
  await editor.getByRole('button',{name:'執行整個範圍並寄信',exact:true}).click();
  const ask=page.getByRole('dialog',{name:'執行整個範圍並寄信？'});
  assert.match(await ask.innerText(),/對整個股票範圍（2 檔）計算 2026\/03\/02 的日 K。完成後會寄信。/);
  await ask.getByRole('button',{name:'執行並寄信',exact:true}).click();
  await editor.locator('.notify-runs tbody tr').first().getByText('已寄到 recovery@example.com').waitFor({timeout:120_000});
  const mail=await (await page.request.get(base+'/__qa/mail')).json();
  assert.equal(mail.items.length,1);
  assert.equal(mail.items[0].subject,'暮盤｜Pine 腳本通知｜收紅收黑｜2026-03-02：2 檔符合');
  // The mail is an outline; the stocks are in the workbook.
  assert.match(mail.items[0].text,/範圍 2 檔，2 檔符合。\n出現最多的標記文字：收黑 1 檔、收紅 1 檔。/);
  assert.doesNotMatch(mail.items[0].text,/台積電/);
  assert.equal(mail.items[0].files.length,1);
  assert.match(mail.items[0].files[0],/^pine-notify-20260302-\d+\.xlsx$/);
  // The workbook the mail carried is the one the page downloads.
  const [download]=await Promise.all([page.waitForEvent('download'),editor.locator('.notify-runs tbody tr').first().getByRole('link',{name:'下載 Excel'}).click()]);
  assert.match(download.suggestedFilename(),/^pine-notify-20260302-\d+\.xlsx$/);
  const file=path.join(out,download.suggestedFilename());await download.saveAs(file);
  assert.equal(fs.readFileSync(file).subarray(0,2).toString(),'PK');
  report.mail=mail.items[0];
  await page.screenshot({path:path.join(out,'mailed.png'),fullPage:true});

  // A phone's width does not scroll sideways.
  await page.setViewportSize({width:390,height:844});
  const width=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth}));
  assert.ok(width.scroll<=width.width+1,JSON.stringify(width));report.mobile=width;
  await page.screenshot({path:path.join(out,'mobile.png')});
  await page.setViewportSize({width:1440,height:1000});

  // Opening a listed stock goes to its page; deleting removes the notification.
  await editor.locator('.notify-runs tbody tr').first().getByRole('button',{name:'查看',exact:true}).click();
  await editor.locator('.notify-listed').getByRole('button',{name:'2330',exact:true}).click();
  await page.getByRole('dialog',{name:'個股研究工作台'}).waitFor();
  await page.getByRole('button',{name:'← 返回',exact:true}).click();
  await editor.getByRole('button',{name:'刪除',exact:true}).click();
  await page.getByRole('dialog',{name:/^刪除「.*」？$/}).getByRole('button',{name:'刪除',exact:true}).click();
  await editor.getByRole('button',{name:'建立通知',exact:true}).waitFor();
  // Every confirmation used the site's dialog, never the browser's.
  assert.equal(report.dialogs,undefined);
  assert.match(await page.locator('.strategy-list').innerText(),/已啟用 0／3 個/);

  assert.deepEqual(errors,[]);report.errors=errors;
  fs.writeFileSync(path.join(out,'pine-notify-ui-qa.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({phrases,listed:listed.map(row=>row[0]),mail:mail.items[0].subject,mobile:width,errors}));
  await page.request.post(base+'/__qa/finish');
 }catch(e){
  await page.screenshot({path:path.join(out,'failure.png'),fullPage:true}).catch(()=>{});
  console.error(e);console.error((await page.locator('body').innerText().catch(()=>'')).slice(-3000));process.exitCode=1;
 }finally{await browser.close()}
})();
