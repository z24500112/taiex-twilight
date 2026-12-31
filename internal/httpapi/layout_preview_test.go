package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
	"twstock/internal/disposition"
	"twstock/internal/foreigntrust"
	"twstock/internal/industryflow"
	"twstock/internal/jobs"
	"twstock/internal/notify"
	"twstock/internal/pinenotify"
	"twstock/internal/research"
	"twstock/internal/store"
)

// TestSitePreview serves a vite build of the site on 127.0.0.1:8081 with
// fixture data, for browser acceptance of whole pages: quick screening into
// watchlist groups, the colour themes and the layout audit. It is opt-in
// (SITE_PREVIEW=1, PREVIEW_WEB_DIR=<build output>), uses a disposable schema
// and fixture identities, and never reads production data or tokens.
// /__qa/enter signs the browser in as the fixture administrator; POST
// /__qa/finish ends the test.
func TestSitePreview(t *testing.T) {
	if os.Getenv("SITE_PREVIEW") != "1" {
		t.Skip("opt-in site browser acceptance")
	}
	dir := os.Getenv("PREVIEW_WEB_DIR")
	if dir == "" {
		t.Fatal("PREVIEW_WEB_DIR names the vite build to serve")
	}
	f := recoverySetup(t)
	workerContext, cancelWorker := context.WithCancel(context.Background())
	workerDone := make(chan error, 1)
	go func() { workerDone <- (research.ScreenWorker{S: f.app.S}).Run(workerContext) }()
	defer func() { cancelWorker(); <-workerDone }()
	// The scripts of 腳本文字 conditions, by a stand-in for the Pine host
	// (web/tests/browser/screening-scripts.cjs).
	scripts := &pinenotify.Worker{S: f.app.S, Read: f.app.PineScreenReader(), Engines: func(context.Context) string { return "preview" }}
	texts := &textRunner{slow: 700 * time.Millisecond, stale: map[string]bool{"1102": true}, fails: map[string]bool{"2603": true}, texts: map[string]string{
		"2330": "【綜合】進多｜▲首次級距\n帶量主攻", "2317": "帶量主攻", "1101": "過熱", "3008": "底部翻多 25.0\n帶量主攻", "6488": "爆量停利"}}
	scripts.Batch, scripts.Quick = []pinenotify.Runner{texts}, texts
	go func() {
		for workerContext.Err() == nil {
			_ = scripts.Beat(workerContext)
			_, _ = scripts.ScreeningScriptStep(workerContext)
			_, _ = scripts.ScreeningsStep(workerContext)
			time.Sleep(500 * time.Millisecond)
		}
	}()
	f.app.WebDir = dir
	f.app.AdditionalOrigins = append(f.app.AdditionalOrigins, "http://127.0.0.1:8081", "http://localhost:8081")
	// Telegram and Discord stand in on a local server (web/tests/browser/
	// notify-channels.cjs): the site bot takes 7000001:Q…, a member's own bot
	// 7000002:Q…, and a member asking for a link presses 開始 at once.
	stand := &chatStandIn{tokens: map[string]bool{"7000001:" + strings.Repeat("Q", 35): true, "7000002:" + strings.Repeat("Q", 35): true},
		updates: map[string][]map[string]any{}, sent: map[string][]map[string]any{}, hooks: map[string][]map[string]any{}, blocked: map[string]bool{}, deadHook: "/404000000/"}
	stand.updates["7000002:"+strings.Repeat("Q", 35)] = []map[string]any{{"update_id": 100.0,
		"message": map[string]any{"text": "hi", "chat": map[string]any{"id": 8888, "type": "private", "first_name": "會員"}}}}
	stand.onUpdates = func(token string) []map[string]any {
		var code string
		if token != "7000001:"+strings.Repeat("Q", 35) || f.app.S.DB.QueryRow(context.Background(),
			`SELECT code FROM notify_telegram_links WHERE channel_id IS NULL AND expires_at>now() ORDER BY created_at DESC LIMIT 1`).Scan(&code) != nil {
			return nil
		}
		return []map[string]any{{"message": map[string]any{"text": "/start " + code, "chat": map[string]any{"id": 5551, "type": "private", "first_name": "驗收會員"}}}}
	}
	standSrv := httptest.NewServer(stand)
	defer standSrv.Close()
	f.app.NotifyMessenger = &notify.Messenger{TelegramAPI: standSrv.URL, DiscordAPI: standSrv.URL, Vault: f.app.Vault, Origin: "http://127.0.0.1:8081", Client: standSrv.Client()}
	f.sql(t, `UPDATE users SET display_name='驗收管理員' WHERE id=$1`, f.uid)
	// Ten stocks and an ETF, each with its own price level, so that a
	// threshold on the close matches some of them.
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES
	('2330','驗收台積','twse','stock','2000-01-01'),('2317','驗收鴻海','twse','stock','2000-01-01'),
	('1101','驗收台泥','twse','stock','2000-01-01'),('1102','驗收亞泥','twse','stock','2000-01-01'),
	('2603','驗收長榮','twse','stock','2000-01-01'),('2882','驗收國泰金','twse','stock','2000-01-01'),
	('3008','驗收大立光','twse','stock','2000-01-01'),('6488','驗收環球晶','tpex','stock','2000-01-01'),
	('8069','驗收元太','tpex','stock','2000-01-01'),('5483','驗收中美晶','tpex','stock','2000-01-01'),
	('0050','驗收ETF','twse','etf','2000-01-01');
	INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,true,'test' FROM generate_series(current_date-600,current_date,'1 day')d WHERE extract(isodow from d)<6;
	INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision)
	SELECT i.symbol,c.date,b+20*sin(extract(doy from c.date)/12),b+4+20*sin(extract(doy from c.date)/12),b-4+20*sin(extract(doy from c.date)/12),b+2+20*sin(extract(doy from c.date)/12),
	1000123,100000000,2,i.market,'test',1
	FROM calendar c CROSS JOIN (SELECT symbol,market,30+(row_number() OVER (ORDER BY symbol))*25 b FROM instruments) i;
	INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,source,revision) SELECT symbol,date,100,2100,1100,100,'test',2 FROM prices;
	INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) SELECT symbol,date,2000,1000,15,'test',2 FROM prices;
	INSERT INTO shares(symbol,date,issued,source,revision) SELECT symbol,current_date-600,10000000,'test',3 FROM instruments;
	INSERT INTO official_minutes(symbol,date,minute,session,open,high,low,close,volume,revision) SELECT '2330',d::date,d+interval '9 hour'+m*interval '1 minute','regular',150+sin(m/5.0),152+sin(m/5.0),148+sin(m/5.0),151+sin(m/5.0),1000+m*10,1 FROM generate_series(current_date-4,current_date,'1 day')d CROSS JOIN generate_series(0,270)m WHERE m NOT BETWEEN 50 AND 54;
	INSERT INTO official_minute_days(symbol,date,row_count,revision) SELECT '2330',d,266,1 FROM generate_series(current_date-4,current_date,'1 day')d;`)
	// Index and futures bars for the 指數／期貨 page.
	seedMarket(t, f)
	seedCompanies(t, f)
	seedLate(t, f, 2)
	// 盤後總覽's news: made-up headlines for each feed, a dozen in 台股要聞
	// to scroll, two of them about listed stocks (one about three, more than a
	// row has room for). The links go nowhere.
	f.sql(t, `INSERT INTO news_items(feed,external_id,title,summary,url,publisher,published_at,stocks)
	SELECT 'tw',n::text,'驗收要聞 '||n||'：示範標題，長度在寬螢幕也放不下一行，用來檢查截斷、滑鼠移上顯示完整標題，以及手機上兩行截斷的樣子是否正常',
	 CASE WHEN n<=3 THEN '驗收摘要 '||n||'，只顯示一行，超過的部分以省略號結束。這一段文字刻意寫長一點，確定會被截斷。' ELSE '' END,
	 'https://news.invalid/tw/'||n,'鉅亨網',now()-n*interval '37 minute',
	 CASE WHEN n=1 THEN '[{"symbol":"2330","name":"驗收台積"},{"symbol":"2317","name":"驗收鴻海"},{"symbol":"1102","name":"驗收亞泥"}]'::jsonb WHEN n=2 THEN '[{"symbol":"1101","name":"驗收台泥"}]' ELSE '[]' END
	FROM generate_series(1,12) n;
	INSERT INTO news_items(feed,external_id,title,url,publisher,published_at)
	SELECT 'advisor','a'||n,'驗收投顧 '||n||'：示範看法','https://news.invalid/advisor/'||n,CASE WHEN n=1 THEN '甲報 等 3 家' ELSE '乙報' END,now()-n*interval '3 hour' FROM generate_series(1,5) n
	UNION ALL SELECT 'world_finance','f'||n,'驗收國際財經 '||n,'https://news.invalid/finance/'||n,'鉅亨網',now()-n*interval '50 minute' FROM generate_series(1,6) n
	UNION ALL SELECT 'world','w'||n,'驗收國際要聞 '||n,'https://news.invalid/world/'||n,'丙報',now()-n*interval '2 hour' FROM generate_series(1,9) n
	UNION ALL SELECT 'english','e'||n,'Sample world headline '||n||': markets weigh the latest figures as leaders meet','https://news.invalid/english/'||n,
	 (ARRAY['CNBC','BBC','MarketWatch','Investing.com','紐約時報','衛報'])[1+n%6],now()-n*interval '25 minute' FROM generate_series(1,10) n;
	INSERT INTO news_feeds(feed,last_attempt_at,last_success_at,item_count) SELECT feed,now(),now()-interval '4 minute',count(*) FROM news_items GROUP BY feed;`)
	// 2330's branches for the stock page's 籌碼 tab: twenty branches of
	// ten brokers trading odd lots over the last sixty days, each day's
	// report at two price levels for the average prices.
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
	SELECT 'TaiwanSecuritiesTraderInfo','','2000-01-01',id,jsonb_build_object('securities_trader_id',id,'securities_trader',name),1 FROM (VALUES
	 ('9200','凱基'),('9268','凱基-台北'),('9227','凱基-城中'),('9800','元大'),('9837','元大-松江'),('1480','美商高盛'),('1560','港商野村'),
	 ('9600','富邦'),('9666','富邦-南屯'),('5850','統一'),('9300','華南永昌'),('1470','台灣摩根士丹利'),('1440','美林'),('9A00','永豐金'),
	 ('9A9G','永豐金-天母'),('9B2n','台新-西松'),('7790','國票'),('8150','台新'),('1650','新加坡商瑞銀'),('9100','群益金鼎')) v(id,name);
	INSERT INTO broker_branch_days(symbol,date,row_count,revision) SELECT '2330',date,20,4 FROM prices WHERE symbol='2330' AND date>=current_date-60;
	WITH d AS (SELECT date,close,(row_number() OVER (ORDER BY date))::float8 i FROM prices WHERE symbol='2330' AND date>=current_date-60),
	b AS (SELECT payload->>'securities_trader_id' id,payload->>'securities_trader' name,(row_number() OVER (ORDER BY record_key))::float8 k FROM dataset_records WHERE dataset='TaiwanSecuritiesTraderInfo'),
	x AS (SELECT d.date,d.close,b.id,replace(b.name,'-','') name,(1000*floor(10+9*sin(d.i*0.7+b.k*1.3))+250)::numeric buy,(1000*floor(10+9*cos(d.i*0.5+b.k*0.9))+120)::numeric sell FROM d,b),
	saved AS (INSERT INTO broker_branch_daily(symbol,date,branch_id,name,buy,sell,revision) SELECT '2330',date,id,name,buy,sell,4 FROM x RETURNING 1)
	INSERT INTO raw_data(source,dataset,symbol,date,payload,revision)
	SELECT 'finmind','TaiwanStockTradingDailyReport','2330',date,jsonb_agg(r),4 FROM (
	 SELECT date,jsonb_build_object('securities_trader_id',id,'securities_trader',name,'price',close,'buy',buy-1000*floor(buy/2000),'sell',sell-1000*floor(sell/2000)) r FROM x
	 UNION ALL SELECT date,jsonb_build_object('securities_trader_id',id,'securities_trader',name,'price',close+1,'buy',1000*floor(buy/2000),'sell',1000*floor(sell/2000)) FROM x) z GROUP BY date`)
	// 2330's holders and margin purchases for the stock page's side tabs:
	// foreign holdings, a margin balance whose day detail adds up, dealer
	// flows, the funds' report of the last quarter and two monthly insider
	// reports.
	f.sql(t, `UPDATE institutional SET dealer_buy=20000+round(15000*sin(extract(doy from date)/9)),dealer_sell=20000 WHERE symbol='2330';
	INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
	SELECT 'TaiwanStockShareholding','2330',date,'0',jsonb_build_object('ForeignInvestmentShares',4000000+round(300000*sin(extract(doy from date)/15)),
		'ForeignInvestmentSharesRatio',round(((4000000+round(300000*sin(extract(doy from date)/15)))/100000.0)::numeric,2)),1 FROM prices WHERE symbol='2330';
	INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
	SELECT 'TaiwanStockInstitutionalInvestorsBuySell','2330',date,v.k,jsonb_build_object('name',v.n,'buy',v.b,'sell',v.s),1 FROM institutional,
		LATERAL(VALUES('0','Dealer_self',round(dealer_buy*0.4),round(dealer_sell*0.4)),('1','Dealer_Hedging',dealer_buy-round(dealer_buy*0.4),dealer_sell-round(dealer_sell*0.4)))v(k,n,b,s)
	WHERE symbol='2330';
	INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
	SELECT 'TaiwanStockMarginPurchaseShortSale','2330',date,'0',jsonb_build_object('MarginPurchaseTodayBalance',b,'MarginPurchaseYesterdayBalance',COALESCE(lag(b) OVER w,b),
		'MarginPurchaseBuy',300,'MarginPurchaseCashRepayment',20,'MarginPurchaseSell',280-(b-COALESCE(lag(b) OVER w,b)),'MarginPurchaseLimit',2500,'ShortSaleTodayBalance',30),1
	FROM (SELECT date,500+round(200*sin(extract(doy from date)/12)) b FROM prices WHERE symbol='2330') m WINDOW w AS (ORDER BY date);
	INSERT INTO company_capital(symbol,data_date,market,amount) VALUES('2330',current_date-600,'twse',259300000000);
	INSERT INTO sitca_imports(quarter_end,company,imported_at) VALUES((date_trunc('quarter',current_date)-interval '1 day')::date,'A0005',now());
	INSERT INTO sitca_fund_holdings(quarter_end,company,fund,symbol,kind,amount,nav_percent,revision)
	SELECT q,'A0005','驗收基金','2330','國內上市',(SELECT close FROM prices WHERE symbol='2330' AND date<=q ORDER BY date DESC LIMIT 1)*300000,50,1
	FROM (SELECT (date_trunc('quarter',current_date)-interval '1 day')::date q) x;
	-- The fund on MOPS (all positions) and its issuer's portfolio: 310 lots of
	-- 2330 by share, 10 more than the report's amount gives.
	INSERT INTO etf_quarter_holdings(quarter_end,company,fund,symbol,ratio,revision)
	SELECT q,'A00005','驗收基金證券投資信託基金',s,r,1 FROM (SELECT (date_trunc('quarter',current_date)-interval '1 day')::date q) x
	CROSS JOIN (VALUES('2330',50.00),('2317',0.50)) v(s,r);
	INSERT INTO etf_issuer_holdings(trade_date,issuer,ticker,fund,symbol,shares,nav,revision)
	SELECT (SELECT max(date) FROM calendar WHERE is_open AND market='all' AND date<=q),'yuanta','0050','驗收基金證券投資信託基金','2330',310000,1,1
	FROM (SELECT (date_trunc('quarter',current_date)-interval '1 day')::date q) x;
	INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
	SELECT 'MOPSInsiderHoldings','2330',(date_trunc('month',current_date)-n*interval '1 month'-interval '1 day')::date,'holdings',
		jsonb_build_object('published_on',(date_trunc('month',current_date)-(n-1)*interval '1 month'+interval '14 days')::date,'lines',jsonb_build_array(
		jsonb_build_object('title','董事長本人','name','甲','shares',150000-n*10000,'related',0),jsonb_build_object('title','董事本人','name','乙公司','shares',320000,'related',0),
		jsonb_build_object('title','副總經理本人','name','丙','shares',9000,'related',0))),1
	FROM generate_series(1,3) n;
	-- Weekly TDCC holder table totals that grow by 37 lots a week, so the site's
	-- share count (the latest week) and the 籌碼K線 app's (the week before,
	-- rounded to 100 lots) differ.
	INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
	SELECT 'TaiwanStockHoldingSharesPer','2330',d::date,'16',jsonb_build_object('HoldingSharesLevel','total','people',1000,'unit',10012345+37000*row_number() OVER (ORDER BY d)),1
	FROM generate_series(current_date-420,current_date,'1 day') d WHERE extract(isodow FROM d)=5;
	-- Every level: 100 lots or fewer about 40% of the shares and moving from
	-- week to week, 200 and 400 lots or fewer 44% and 49%, more than 400 lots
	-- 51%, for the lines of the 集保持股比例 panel.
	INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
	SELECT 'TaiwanStockHoldingSharesPer','2330',t.date,l.key,jsonb_build_object('HoldingSharesLevel',l.level,'people',l.people,
		'unit',round((t.payload->>'unit')::numeric*(l.share+CASE WHEN l.key='1' THEN 0.02*sin(extract(doy FROM t.date)/20) ELSE 0 END))),1
	FROM dataset_records t CROSS JOIN (VALUES('0','1-999',0.02,5000),('1','1,000-5,000',0.20,3000),('2','5,001-10,000',0.06,400),
		('3','10,001-15,000',0.03,120),('4','15,001-20,000',0.02,60),('5','20,001-30,000',0.02,40),('6','30,001-40,000',0.01,15),
		('7','40,001-50,000',0.01,11),('8','50,001-100,000',0.03,20),('9','100,001-200,000',0.04,8),('10','200,001-400,000',0.05,5),
		('11','400,001-600,000',0.06,3),('12','600,001-800,000',0.05,2),('13','800,001-1,000,000',0.05,1),('14','more than 1,000,001',0.35,4)) l(key,level,share,people)
	WHERE t.dataset='TaiwanStockHoldingSharesPer' AND t.symbol='2330' AND t.record_key='16';
	-- The source's rows carry their statistics day, which groups them into weeks.
	UPDATE dataset_records SET payload=payload||jsonb_build_object('date',date::text) WHERE dataset='TaiwanStockHoldingSharesPer' AND symbol='2330';`)
	// A finished Pine Screener scan: two stocks pass, one failed to run.
	f.sql(t, `WITH job AS (INSERT INTO jobs(kind,state,done,total) VALUES('screening','completed',3,3) RETURNING id),
	run AS (INSERT INTO screening_runs(user_id,job_id,requested_date,date,definition,engine_version,revision,completed_at)
		SELECT $1,id,current_date,current_date,'{"markets":["twse"],"condition":{"op":"","left":{},"right":{}},"sort":{},"descending":true,"pine":{"script_id":0,"name":"驗收指標","timeframe":"1D","bars":500}}','test',1,now() FROM job RETURNING id),
	day AS (INSERT INTO screening_run_days(run_id,date,universe,completed_at) SELECT id,current_date,'["2330","2317","1101"]',now() FROM run)
	INSERT INTO screening_results(run_id,date,symbol,status,payload)
	SELECT run.id,current_date,r.symbol,r.status,jsonb_build_object('symbol',r.symbol,'name',r.name,'market','twse','status',r.status,'error',r.error,
		'plots',CASE WHEN r.status='matched' THEN jsonb_build_array(jsonb_build_object('id','plot_0','title','收盤','screener',true,'value',r.value,'previous',r.value-1)) END)
	FROM run CROSS JOIN (VALUES('2330','驗收台積','matched',NULL,102.0),('2317','驗收鴻海','matched',NULL,77.0),('1101','驗收台泥','unknown','指標執行錯誤',NULL)) r(symbol,name,status,error,value)`, f.uid)
	// Earlier scans to delete, one of them still running (掃描紀錄).
	f.sql(t, `WITH jobs AS (INSERT INTO jobs(kind,state,done,total,created_at,updated_at) SELECT 'screening',CASE n WHEN 1 THEN 'running' ELSE 'completed' END,CASE n WHEN 1 THEN 1 ELSE 2 END,2,now()-n*interval '1 day',now()-n*interval '1 day' FROM generate_series(1,5) n RETURNING id,created_at),
	run AS (INSERT INTO screening_runs(user_id,job_id,requested_date,date,definition,engine_version,revision,created_at,completed_at)
		SELECT $1,id,current_date-1,current_date-1,jsonb_build_object('markets',jsonb_build_array('twse'),'pine',jsonb_build_object('script_id',0,'name','驗收舊掃描','timeframe','1W','bars',500)),'test',1,created_at,now() FROM jobs ORDER BY id DESC RETURNING id),
	day AS (INSERT INTO screening_run_days(run_id,date,universe,completed_at) SELECT id,current_date-1,'["2330"]',now() FROM run)
	INSERT INTO screening_results(run_id,date,symbol,status,payload) SELECT id,current_date-1,'2330','matched','{"symbol":"2330","name":"驗收台積","market":"twse","status":"matched"}' FROM run`, f.uid)
	// 2330's Excel-rule verdicts for the last 40 days. With no broker branch
	// detail, 短線方向 (interval lots) has no verdict while %短線方向 has one.
	var from, to string
	if err := f.app.S.DB.QueryRow(context.Background(), `SELECT min(date)::text,max(date)::text FROM prices WHERE symbol='2330' AND date>current_date-40`).Scan(&from, &to); err != nil {
		t.Fatal(err)
	}
	analyst := jobs.Worker{S: f.app.S}
	if err := analyst.Analyze(context.Background(), "2330", "finmind", 0, from, to); err != nil {
		t.Fatal(err)
	}
	// 外投本比: five stocks' foreign buying differs by stock and weekday, so
	// the four periods rank the stocks differently.
	f.sql(t, `UPDATE institutional n SET foreign_buy=n.foreign_buy+k.lots*1000*extract(isodow FROM n.date)::int
	FROM (VALUES('2317',40),('1101',25),('6488',90),('5483',12),('3008',3)) k(symbol,lots) WHERE n.symbol=k.symbol AND n.date>current_date-45`)
	if err := foreigntrust.Sync(context.Background(), f.app.S, to, time.Minute); err != nil {
		t.Fatal(err)
	}
	// 資金流向 of the stocks here, in four industries.
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockInfo',s,current_date-30,'flow',jsonb_build_object('industry_category',n),1
		FROM (VALUES('2330','半導體業'),('6488','半導體業'),('5483','半導體業'),('2317','其他電子業'),('1101','水泥工業'),('1102','水泥工業'),('2603','航運業')) x(s,n) ON CONFLICT DO NOTHING`)
	if err := industryflow.SyncNow(context.Background(), f.app.S, to, time.Minute); err != nil {
		t.Fatal(err)
	}
	// 處置股: 驗收鴻海 one 第一款 day from disposition (on the exchange's
	// list too, and in the fixture member's watchlist), 驗收環球晶 four counted
	// days running, 驗收台泥 five of the last nine; 驗收元太 was one away the
	// day before and is announced on the last day; 驗收大立光 and 驗收長榮 are
	// under disposition. Earlier dispositions: 鴻海 16 business days ago
	// (a disposition the next day would be a repeat), 長榮 14 before its
	// current one, 台泥 60 days ago.
	f.sql(t, `WITH days AS(SELECT date,row_number() OVER(ORDER BY date DESC) n FROM calendar WHERE market='all' AND is_open AND date<=$1::date)
	INSERT INTO exchange_attention(market,date,symbol,name,clauses,counted,description)
	SELECT 'twse',date,'2317','驗收鴻海','{1}'::smallint[],true,'最近六個營業日累積收盤價漲幅達33.10%﹝第一款﹞。' FROM days WHERE n IN (1,2)
	UNION ALL SELECT 'tpex',date,'6488','驗收環球晶','{3}'::smallint[],true,'當日之成交量較最近六十個營業日日平均成交量放大6.2倍(第三款)' FROM days WHERE n BETWEEN 1 AND 4
	UNION ALL SELECT 'twse',date,'1101','驗收台泥','{4}'::smallint[],true,'當日之週轉率為11.20%﹝第四款﹞。' FROM days WHERE n IN (1,3,5,7,9)
	UNION ALL SELECT 'tpex',date,'8069','驗收元太','{1}'::smallint[],true,'最近六個營業日(含當日)累積之最後成交價漲幅達31.20%(第一款)' FROM days WHERE n IN (1,2,3)
	UNION ALL SELECT 'twse',date,'2882','驗收國泰金','{13}'::smallint[],false,'當日沖銷成交量占總成交量比率達65.00%﹝第十三款﹞。' FROM days WHERE n=1`, to)
	f.sql(t, `WITH days AS(SELECT date,row_number() OVER(ORDER BY date DESC) n FROM calendar WHERE market='all' AND is_open AND date<=$1::date)
	INSERT INTO exchange_dispositions(market,announced_on,symbol,name,condition,measure,period_start,period_end,repeat,day_trade,match_minutes,prepay,content)
	SELECT 'tpex',date,'8069','驗收元太','連續3個營業日','第一次處置',date+3,date+9,false,false,2,'partial','' FROM days WHERE n=1
	UNION ALL SELECT 'twse',date,'3008','驗收大立光','連續三次','第一次處置',date+1,date+7,false,false,2,'partial','' FROM days WHERE n=3
	UNION ALL SELECT 'twse',date,'2603','驗收長榮','連續三次及當日沖銷標準','第二次處置',date+1,date+11,true,true,2,'all','' FROM days WHERE n=6
	UNION ALL SELECT 'twse',date,'2317','驗收鴻海','連續三次','第一次處置',date+1,date+7,false,false,2,'partial','' FROM days WHERE n=16
	UNION ALL SELECT 'twse',date,'2603','驗收長榮','最近十個營業日已有六次','第一次處置',date+1,date+7,false,false,2,'partial','' FROM days WHERE n=20
	UNION ALL SELECT 'twse',date,'1101','驗收台泥','連續五次','第一次處置',date+1,date+7,false,false,2,'partial','' FROM days WHERE n=60`, to)
	f.sql(t, `INSERT INTO exchange_disposition_candidates(market,date,symbol,name,situation) VALUES('twse',$1::date,'2317','驗收鴻海','連續二次')`, to)
	// 融資融券 on the last day (the next day's status): 鴻海 stops both, 長榮
	// on 融資分配, 元太's ratio lowered for its volume, 大立光 and 台泥 with a
	// stop (停券) next and later; 環球晶 is not a margin security.
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
	SELECT 'TaiwanStockMarginPurchaseShortSale',s,$1::date,'preview',jsonb_build_object('Note',n),1 FROM (VALUES('2330',' '),('2317','OX '),('2603','@ '),('8069','11     C'),('3008',' '),('1101',' ')) v(s,n)
	UNION ALL SELECT 'TaiwanStockMarginShortSaleSuspension','3008',$1::date+1,'preview',jsonb_build_object('end_date',$1::date+7,'reason','股東常會'),1
	UNION ALL SELECT 'TaiwanStockMarginShortSaleSuspension','1101',$1::date+20,'preview',jsonb_build_object('end_date',$1::date+26,'reason','除息'),1
	ON CONFLICT DO NOTHING`, to)
	f.sql(t, `INSERT INTO watchlists(user_id,symbol) VALUES($1,'2317') ON CONFLICT DO NOTHING`, f.uid)
	seedCalendar(t, f)
	// Another member shares a template, a strategy and a script, and keeps
	// one of each private (他人分享, sharing.go).
	screenRaw, _ := json.Marshal(research.DefaultScreen())
	strategyRaw, _ := json.Marshal(research.DefaultDefinition())
	f.sql(t, `INSERT INTO users(username,password_hash,display_name,status,role) VALUES('preview_peer','unused','分享會員','active','member')`)
	f.sql(t, `INSERT INTO screeners(user_id,name,definition,shared_at) SELECT id,'分享的收盤範本',$1::jsonb,now()-interval '1 day' FROM users WHERE username='preview_peer'
	UNION ALL SELECT id,'私人範本',$1::jsonb,NULL FROM users WHERE username='preview_peer'`, screenRaw)
	f.sql(t, `INSERT INTO strategies(user_id,name,draft,shared_at) SELECT id,'分享的均線策略',$1::jsonb,now()-interval '1 day' FROM users WHERE username='preview_peer'
	UNION ALL SELECT id,'私人策略',$1::jsonb,NULL FROM users WHERE username='preview_peer'`, strategyRaw)
	f.sql(t, `INSERT INTO pine_scripts(user_id,name,source,shared_at) SELECT id,'分享的 10 期均線',$1,now()-interval '1 day' FROM users WHERE username='preview_peer'
	UNION ALL SELECT id,'私人腳本',$1,NULL FROM users WHERE username='preview_peer'`,
		"//@version=6\nindicator(\"分享的 10 期均線\", overlay=true)\nplot(ta.sma(close, 10), color=color.teal)")
	// The fixture administrator's own, shared: the switch and delete button.
	f.sql(t, `INSERT INTO screeners(user_id,name,definition,shared_at) VALUES($1,'驗收共用範本',$2,now())`, f.uid, screenRaw)
	f.sql(t, `INSERT INTO strategies(user_id,name,draft,shared_at) VALUES($1,'驗收共用策略',$2,now())`, f.uid, strategyRaw)
	// Pine 腳本通知 runs in the data center's 使用者任務: the administrator's
	// own finished run, which opens on its page, and a member's running one.
	f.sql(t, `WITH rule AS (INSERT INTO pine_notify_rules(user_id,name,source,universe,analysis_state)
		SELECT id,name,$2,'{"markets":["twse"],"symbols":[]}'::jsonb,'done' FROM (VALUES($1::bigint,'驗收腳本通知')) v(id,name)
		UNION ALL SELECT id,'會員的腳本通知',$2,'{"markets":["twse"],"symbols":[]}'::jsonb,'done' FROM users WHERE username='preview_peer' RETURNING *)
	INSERT INTO pine_notify_runs(rule_id,user_id,trading_date,origin,state,name,source,bars,universe,markers,notify_all,send_mail,send_empty,
		total,done,hits,started_at,completed_at,mail_state)
	SELECT id,user_id,current_date,'manual',CASE WHEN user_id=$1 THEN 'completed' ELSE 'running' END,name,source,bars,universe,markers,false,false,true,
		1995,CASE WHEN user_id=$1 THEN 1995 ELSE 509 END,CASE WHEN user_id=$1 THEN 75 ELSE 0 END,now()-interval '3 minutes',
		CASE WHEN user_id=$1 THEN now()-interval '1 minute' END,CASE WHEN user_id=$1 THEN 'skipped' ELSE 'pending' END FROM rule`,
		f.uid, "//@version=6\nindicator(\"驗收腳本通知\")\nplot(close)")
	var before string
	f.app.S.DB.QueryRow(context.Background(), `SELECT max(date)::text FROM calendar WHERE market='all' AND is_open AND date<$1::date`, to).Scan(&before)
	for _, day := range []string{before, to} {
		if _, err := disposition.Refresh(context.Background(), f.app.S, day); err != nil {
			t.Fatal(err)
		}
	}
	// 回測結果: the administrator's backtest of the last year, run by the
	// backtest worker before the preview opens, against the benchmarks'
	// total return indices.
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
	SELECT 'TaiwanStockPriceLimit',symbol,date,'test',jsonb_build_object('limit_up',round(close*1.1,2),'limit_down',round(close*0.9,2)),1 FROM prices
	ON CONFLICT DO NOTHING;
	INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status) SELECT symbol,ds,current_date-600,current_date,'test','no_data'
	FROM instruments CROSS JOIN unnest(ARRAY['TaiwanStockDividend','TaiwanStockSplitPrice','TaiwanStockCapitalReductionReferencePrice']) ds;
	INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
	SELECT 'TaiwanStockTotalReturnIndex',i.s,c.date,'0',jsonb_build_object('price',round((i.b*(1+0.0005*c.n+0.04*sin(c.n/17.0)))::numeric,2),'stock_id',i.s),1
	FROM (SELECT date,row_number() OVER (ORDER BY date) n FROM calendar WHERE market='all' AND is_open) c CROSS JOIN (VALUES('TAIEX',30000),('TPEx',300)) i(s,b)
	ON CONFLICT DO NOTHING`)
	backtest := research.DefaultDefinition()
	backtest.MaxPositions, backtest.Allocation, backtest.HoldDays, backtest.StopLoss, backtest.TakeProfit = 5, .2, 10, .08, .15
	backtestRaw, _ := json.Marshal(backtest)
	var version, run, backtestJob int64
	if err := f.app.S.DB.QueryRow(context.Background(), `WITH s AS (INSERT INTO strategies(user_id,name,draft) VALUES($1,'驗收均線回測',$2) RETURNING id)
		INSERT INTO strategy_versions(strategy_id,version,definition) SELECT id,1,$2 FROM s RETURNING id`, f.uid, backtestRaw).Scan(&version); err != nil {
		t.Fatal(err)
	}
	if err := f.app.S.DB.QueryRow(context.Background(), `INSERT INTO backtests(user_id,version_id,start_date,end_date,engine_version)
		VALUES($1,$2,current_date-365,current_date-1,$3) RETURNING id`, f.uid, version, research.EngineVersion).Scan(&run); err != nil {
		t.Fatal(err)
	}
	if err := f.app.S.DB.QueryRow(context.Background(), `INSERT INTO jobs(kind,params,created_by,message,state) VALUES('backtest',
		jsonb_build_object('run_id',$1::bigint,'fill_missing',false,'start',(current_date-365)::text,'end',(current_date-1)::text),$2,'等待資料檢查與回測','paused') RETURNING id`,
		run, f.uid).Scan(&backtestJob); err != nil {
		t.Fatal(err)
	}
	f.sql(t, `UPDATE backtests SET job_id=$1 WHERE id=$2`, backtestJob, run)
	f.sql(t, `UPDATE jobs SET state='queued' WHERE id=$1`, backtestJob)
	// Two condition sets: 回測結果 compares them and names each trip's.
	three := 3
	sets := research.DefaultDefinition()
	sets.MaxPositions, sets.Allocation, sets.HoldDays = 5, .2, 10
	sets.Sets = []research.ConditionSet{
		{Name: "均線多頭", Entry: sets.Entry, Exit: sets.Exit},
		{Name: "跌深反彈", Entry: research.Condition{Op: "lt", Left: research.Operand{Field: "close"}, Right: research.Operand{Field: "sma", Period: 20}},
			Exit: research.Condition{Op: "gt", Left: research.Operand{Field: "close"}, Right: research.Operand{Field: "sma", Period: 20}}, HoldDays: &three,
			// Kept while it closes above the day before, added to while up 1%.
			HoldIf: &research.Condition{Op: "gt", Left: research.Operand{Field: "close"}, Right: research.Operand{Field: "close", Lag: 1}},
			AddIf:  &research.Condition{Op: "gte", Left: research.Operand{Field: "position_return"}, Right: research.Operand{Value: .01}}},
	}
	sets.Normalize()
	setsRaw, _ := json.Marshal(sets)
	var setsVersion, setsRun, setsJob int64
	if err := f.app.S.DB.QueryRow(context.Background(), `WITH s AS (INSERT INTO strategies(user_id,name,draft) VALUES($1,'驗收兩套回測',$2) RETURNING id)
		INSERT INTO strategy_versions(strategy_id,version,definition) SELECT id,1,$2 FROM s RETURNING id`, f.uid, setsRaw).Scan(&setsVersion); err != nil {
		t.Fatal(err)
	}
	if err := f.app.S.DB.QueryRow(context.Background(), `INSERT INTO backtests(user_id,version_id,start_date,end_date,engine_version)
		VALUES($1,$2,current_date-365,current_date-1,$3) RETURNING id`, f.uid, setsVersion, research.EngineVersion).Scan(&setsRun); err != nil {
		t.Fatal(err)
	}
	if err := f.app.S.DB.QueryRow(context.Background(), `INSERT INTO jobs(kind,params,created_by,message,state) VALUES('backtest',
		jsonb_build_object('run_id',$1::bigint,'fill_missing',false,'start',(current_date-365)::text,'end',(current_date-1)::text),$2,'等待資料檢查與回測','paused') RETURNING id`,
		setsRun, f.uid).Scan(&setsJob); err != nil {
		t.Fatal(err)
	}
	f.sql(t, `UPDATE backtests SET job_id=$1 WHERE id=$2`, setsJob, setsRun)
	f.sql(t, `UPDATE jobs SET state='queued' WHERE id=$1`, setsJob)
	// A pool following 驗收共用範本 (research-v15): 回測結果 shows its selection.
	var poolScreener, pooledVersion, pooledRun, pooledJob int64
	if err := f.app.S.DB.QueryRow(context.Background(), `SELECT id FROM screeners WHERE user_id=$1 AND name='驗收共用範本'`, f.uid).Scan(&poolScreener); err != nil {
		t.Fatal(err)
	}
	screenDef := research.DefaultScreen()
	pooled := research.DefaultDefinition()
	pooled.MaxPositions, pooled.Allocation, pooled.HoldDays = 3, .3, 5
	pooled.Screen = &research.PoolScreen{ScreenerID: poolScreener, Name: "驗收共用範本", Definition: &screenDef}
	pooledRaw, _ := json.Marshal(pooled)
	if err := f.app.S.DB.QueryRow(context.Background(), `WITH s AS (INSERT INTO strategies(user_id,name,draft) VALUES($1,'驗收連動選股回測',$2) RETURNING id)
		INSERT INTO strategy_versions(strategy_id,version,definition) SELECT id,1,$2 FROM s RETURNING id`, f.uid, pooledRaw).Scan(&pooledVersion); err != nil {
		t.Fatal(err)
	}
	if err := f.app.S.DB.QueryRow(context.Background(), `INSERT INTO backtests(user_id,version_id,start_date,end_date,engine_version)
		VALUES($1,$2,current_date-200,current_date-1,$3) RETURNING id`, f.uid, pooledVersion, research.EngineVersion).Scan(&pooledRun); err != nil {
		t.Fatal(err)
	}
	if err := f.app.S.DB.QueryRow(context.Background(), `INSERT INTO jobs(kind,params,created_by,message,state) VALUES('backtest',
		jsonb_build_object('run_id',$1::bigint,'fill_missing',false,'start',(current_date-200)::text,'end',(current_date-1)::text),$2,'等待資料檢查與回測','paused') RETURNING id`,
		pooledRun, f.uid).Scan(&pooledJob); err != nil {
		t.Fatal(err)
	}
	f.sql(t, `UPDATE backtests SET job_id=$1 WHERE id=$2`, pooledJob, pooledRun)
	f.sql(t, `UPDATE jobs SET state='queued' WHERE id=$1`, pooledJob)
	backtester, stopBacktests := context.WithCancel(context.Background())
	backtestsDone := make(chan error, 1)
	go func() { backtestsDone <- (research.Worker{S: f.app.S}).Run(backtester) }()
	defer func() { stopBacktests(); <-backtestsDone }()
	for _, job := range []int64{backtestJob, setsJob, pooledJob} {
		for state, deadline := "", time.Now().Add(3*time.Minute); state != "completed"; time.Sleep(200 * time.Millisecond) {
			f.app.S.DB.QueryRow(context.Background(), `SELECT state FROM jobs WHERE id=$1`, job).Scan(&state)
			if state == "completed_with_errors" || state == "needs_input" || time.Now().After(deadline) {
				t.Fatal("the preview's backtest", job, state)
			}
		}
	}
	// Shared backtests (2026-12-15): the member's first one is shared and
	// discussed, its last comment unread; another member shares a copy of the
	// two-set one.
	var peer int64
	if err := f.app.S.DB.QueryRow(context.Background(), `INSERT INTO users(username,password_hash,display_name,status,role)
		VALUES('peer_trader','unused','同好','active','member') RETURNING id`).Scan(&peer); err != nil {
		t.Fatal(err)
	}
	f.sql(t, `UPDATE backtests SET shared_at=now()-interval '2 hour' WHERE id=$1`, run)
	f.sql(t, `INSERT INTO backtest_comments(backtest_id,user_id,body,created_at) VALUES
		($1,$2,'停損 8% 會不會太緊？我改成 12% 之後勝率比較穩。',now()-interval '90 minute'),
		($1,$3,'有道理，我再跑一版 12% 比較看看。',now()-interval '60 minute'),
		($1,$2,'另外持有 10 天可以試 15 天，'||chr(10)||'波段股常常第 11 天才發動。',now()-interval '10 minute')`, run, peer, f.uid)
	f.sql(t, `INSERT INTO backtest_comment_reads(user_id,backtest_id,read_at) VALUES($1,$2,now()-interval '30 minute')`, f.uid, run)
	f.sql(t, `WITH j AS (INSERT INTO jobs(kind,state,done,total,created_by,message) SELECT kind,state,done,total,$2,message FROM jobs WHERE id=$3 RETURNING id),
		b AS (INSERT INTO backtests(user_id,version_id,job_id,start_date,end_date,preflight,result,engine_version,completed_at,shared_at)
			SELECT $2,x.version_id,j.id,x.start_date,x.end_date,x.preflight,x.result,x.engine_version,x.completed_at,now()-interval '1 day' FROM backtests x,j WHERE x.id=$1 RETURNING id)
		INSERT INTO backtest_steps(run_id,step_key,equity,trades,diagnostics) SELECT (SELECT id FROM b),step_key,equity,trades,diagnostics FROM backtest_steps WHERE run_id=$1`, setsRun, peer, setsJob)
	// A backtest waiting on the three data fills it queued, two finished:
	// waiting till tomorrow, so the worker leaves it be.
	f.sql(t, `WITH s AS (INSERT INTO strategies(user_id,name,draft) VALUES($1,'驗收補資料回測',$2) RETURNING id),
	v AS (INSERT INTO strategy_versions(strategy_id,version,definition) SELECT id,1,$2 FROM s RETURNING id),
	b AS (INSERT INTO backtests(user_id,version_id,start_date,end_date,engine_version) SELECT $1,id,current_date-200,current_date-1,$3 FROM v RETURNING id),
	f AS (INSERT INTO jobs(kind,state,params,message) SELECT 'datasets',s,'{"purpose":"backtest"}','匯入完成' FROM unnest(ARRAY['completed','completed','queued']) s RETURNING id)
	INSERT INTO jobs(kind,state,params,created_by,message,next_run) SELECT 'backtest','waiting',
		jsonb_build_object('run_id',(SELECT id FROM b),'fill_missing',true,'dependencies',(SELECT jsonb_agg(id) FROM f)),$1,
		'等待 1 個資料補抓工作；缺漏明細見回測報告',now()+interval '1 day'`, f.uid, backtestRaw, research.EngineVersion)
	f.sql(t, `UPDATE backtests b SET job_id=j.id FROM jobs j WHERE j.kind='backtest' AND (j.params->>'run_id')::bigint=b.id AND b.job_id IS NULL`)
	// 通知管理 (user, 2026-12-26): other members' browsers, chats and webhooks
	// in every state, what was sent to them, and two mails.
	f.sql(t, `INSERT INTO notify_channels(user_id,kind,via,label,target,hint,fingerprint,created_at,last_success_at,failures,last_error,disabled_at,stopped_at,stopped_by) VALUES
		($1,'telegram','site','Telegram・同好','90001','網站機器人','qa-1',now()-interval '6 days',now()-interval '3 hours',0,'',NULL,NULL,NULL),
		($1,'telegram','own','投資討論群','-90002','自己的機器人 @my_stock_bot','qa-2',now()-interval '5 days',now()-interval '2 days',1,'這個聊天室封鎖了機器人',now()-interval '1 day',NULL,NULL),
		($1,'discord','','Discord・股票頻道','','Webhook 123456…','qa-3',now()-interval '4 days',now()-interval '1 day',0,'',NULL,now()-interval '2 hours',$2)`, peer, f.uid)
	f.sql(t, `INSERT INTO notify_subscriptions(user_id,endpoint,p256dh,auth,label,created_at,last_success_at,failures,last_error) VALUES
		($1,'https://push.invalid/qa-1','x','x','Chrome（Windows）',now()-interval '6 days',now()-interval '1 hour',0,''),
		($1,'https://push.invalid/qa-2','x','x','Edge（Windows）',now()-interval '6 days',now()-interval '1 day',2,'推播服務回應 500')`, peer)
	f.sql(t, `INSERT INTO notify_deliveries(user_id,rule_name,date,title,body,symbols,task,results,sent,failed,created_at)
		SELECT $1,CASE WHEN n%3=0 THEN '急漲提醒' ELSE '' END,current_date,CASE n%3 WHEN 0 THEN '急漲提醒' WHEN 1 THEN '快速選股完成' ELSE '處置股推論' END,
			CASE n%3 WHEN 0 THEN '10:05 新符合 2 檔：台積電、鴻海' WHEN 1 THEN '驗收範本：符合 34 檔，執行 1 分 20 秒' ELSE '明天可能進入處置 3 檔' END,
			CASE WHEN n%3=0 THEN '[{"symbol":"2330","name":"台積電","close":1080,"change_rate":0.052},{"symbol":"2317","name":"鴻海","close":210.5,"change_rate":0.061}]' ELSE '[]' END::jsonb,
			CASE n%3 WHEN 1 THEN '{"kind":"screening","run":1}' WHEN 2 THEN '{"kind":"disposition"}' END::jsonb,
			CASE n%4 WHEN 0 THEN '[]' WHEN 1 THEN '[{"subscription":1,"kind":"browser","label":"Chrome（Windows）","status":201,"ok":true},{"channel":2,"kind":"telegram","label":"投資討論群","ok":false,"error":"這個聊天室封鎖了機器人"}]'
				ELSE '[{"channel":1,"kind":"telegram","label":"Telegram・同好","ok":true}]' END::jsonb,
			(n%4<>0)::int,(n%4=1)::int,now()-n*interval '37 minutes' FROM generate_series(1,58) n`, peer)
	f.sql(t, `INSERT INTO notify_deliveries(user_id,rule_name,date,title,body,symbols,task,results,sent,failed,created_at) SELECT u,'',current_date,t,b,'[]',k::jsonb,
			'[{"channel":1,"kind":"telegram","label":"Telegram・同好","ok":true}]',1,0,now()-m*interval '1 minute' FROM unnest(ARRAY[$1,$2]::bigint[]) u,(VALUES
		('ChatGPT 已接上你的暮盤帳號',E'連線方式：登入同意\n權限：查詢、建立、修改與執行\n時間：2026/12/28 12:32\n\n可以先跟它說：「幫我優化最近一次回測的策略」、「幫我優化選股範本的條件」或「今天盤後重點」。更多範例在網站的「AI 連線」。\n\n如果不是你本人操作，請立刻到網站的「AI 連線」中斷它，並更改密碼。','{"kind":"ai","run":1,"stage":"connected"}',3),
		('地端 AI 已中斷，不能再使用你的暮盤帳號',E'連線名稱：書房電腦\n原因：由管理員中斷\n時間：2026/12/28 12:40\n\n要再使用，請到網站的「AI 連線」重新接上。如果不是你本人操作，請更改密碼。','{"kind":"ai","run":2,"stage":"removed"}',1)) x(t,b,k,m)`, peer, f.uid)
	f.sql(t, `INSERT INTO disposition_mail_log(user_id,date,symbols,sent_at,error,created_at) VALUES
		($1,current_date-1,'{2330,2317}',now()-interval '20 hours',NULL,now()-interval '20 hours'),
		($1,current_date-2,'{2317}',NULL,'連不上寄信主機：逾時',now()-interval '44 hours')`, peer)
	// AI 連線 (user, 2026-12-28): connections in every state, the
	// administrator's own and another member's, what they did, a site that
	// waits, and software for the page of the agreement (ai_preview, ai_unknown).
	f.sql(t, `INSERT INTO ai_clients(id,name,redirect_uris) VALUES('ai_preview','Claude','{https://claude.ai/api/mcp/auth_callback}'),('ai_local','Claude Code','{http://localhost:3118/callback}'),('ai_unknown','很會選股的助理 2026 豪華版','{https://helper.example/oauth/callback}')`)
	f.sql(t, `INSERT INTO ai_sites(host,state,name,attempts,first_at,last_at,decided_by,decided_at) VALUES('muse.example','pending','Muse',3,now()-interval '2 days',now()-interval '1 hour',NULL,NULL),
		('helper.example','allowed','很會選股的助理 2026 豪華版',1,now()-interval '9 days',now()-interval '9 days',$1,now()-interval '8 days'),('spam.example','blocked','Free Stock AI',12,now()-interval '9 days',now()-interval '3 days',$1,now()-interval '3 days')`, f.uid)
	f.sql(t, `INSERT INTO ai_connections(user_id,client_id,kind,software,name,scopes,compact,auth_version,created_at,last_used_at,expires_at,revoked_at,revoked_by,revoke_reason)
		SELECT x.*,NULL,'' FROM (SELECT u.id,v.client,v.kind,v.software,v.name,v.scopes,v.compact,u.auth_version-v.old,now()-v.made,now()-v.used,now()+v.until,now()-v.ended FROM users u,(VALUES
			('ai_preview','login','claude','Claude','{read,run}'::text[],false,0,interval '6 days',interval '5 minutes',NULL::interval,NULL::interval),
			('ai_local','login','claude-code','Claude Code','{read,run,manage,admin}',false,0,interval '20 days',interval '35 days',NULL,NULL),
			(NULL,'key','local','書房電腦的 LM Studio（Qwen 小模型，每天早上自動整理）','{read}',true,0,interval '87 days',interval '2 hours',interval '3 days',NULL),
			(NULL,'key','other','自己寫的程式','{read,run}',false,0,interval '100 days',interval '12 days',interval '-10 days',NULL),
			('ai_preview','login','chatgpt','ChatGPT','{read,run}',false,1,interval '40 days',interval '9 days',NULL,NULL),
			(NULL,'login','grok','Grok','{read}',false,0,interval '30 days',interval '4 days',NULL,interval '3 days')) v(client,kind,software,name,scopes,compact,old,made,used,until,ended) WHERE u.id IN ($1,$2)) x`, f.uid, peer)
	f.sql(t, `UPDATE ai_connections SET revoke_reason='會員自行中斷',revoked_by=user_id WHERE revoked_at IS NOT NULL`)
	f.sql(t, `INSERT INTO ai_tokens(hash,connection_id,kind,expires_at) SELECT 'preview-'||id,id,CASE kind WHEN 'key' THEN 'key' ELSE 'refresh' END,now()+interval '30 days' FROM ai_connections WHERE revoked_at IS NULL`)
	f.sql(t, `INSERT INTO ai_calls(connection_id,user_id,at,tool,scope,detail,ok,error,took_ms)
		SELECT c.id,c.user_id,now()-n*interval '41 minutes',(ARRAY['個股總覽','執行選股','執行回測','選股結果','刪除'])[1+n%5],(ARRAY['read','run','run','read','manage'])[1+n%5],
			(ARRAY['2330 台積電','強股名單v2＋產業資金 #115','#74 版本 #71 2021-12-14～2026-12-13','#115 強股名單v2＋產業資金','選股範本 #12'])[1+n%5],n%7<>0,CASE WHEN n%7=0 THEN '已經有 3 個回測在排隊或執行，請等完成再試（用 task_status 查進度）' ELSE '' END,120
		FROM ai_connections c,generate_series(1,34) n WHERE c.name='Claude'`)
	mux := http.NewServeMux()
	mux.Handle("/", f.app.Handler())
	base, _ := url.Parse(f.srv.URL)
	mux.HandleFunc("GET /__qa/enter", func(w http.ResponseWriter, r *http.Request) {
		for _, cookie := range f.client.client.Jar.Cookies(base) {
			c := *cookie
			c.Path = "/"
			c.HttpOnly = true
			c.SameSite = http.SameSiteStrictMode
			http.SetCookie(w, &c)
		}
		http.Redirect(w, r, "/", http.StatusSeeOther)
	})
	done := make(chan struct{})
	var once sync.Once
	// The Discord stand-in's address, for a webhook the browser test pastes.
	mux.HandleFunc("GET /__qa/discord", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(standSrv.URL)) })
	// The fixture's finished tasks as if they had just ended, each told about
	// (notify-tasks.cjs); the preview runs no notify service.
	mux.HandleFunc("POST /__qa/tasks", func(w http.ResponseWriter, r *http.Request) {
		db, ctx := f.app.S.DB, r.Context()
		for _, q := range []string{`DELETE FROM notify_tasks`,
			`UPDATE jobs SET created_at=now()-interval '95 seconds',updated_at=now() WHERE kind IN ('screening','backtest') AND state IN ('completed','completed_with_errors','needs_input') AND created_at>now()-interval '20 hours'`,
			`UPDATE pine_notify_runs SET created_at=now()-interval '95 seconds',completed_at=now() WHERE state='completed'`} {
			if _, err := db.Exec(ctx, q); err != nil {
				http.Error(w, err.Error(), 500)
				return
			}
		}
		if err := notify.Tasks(ctx, f.app.S, func(ctx context.Context, d notify.Delivery) (notify.Delivery, error) {
			return notify.Deliver(ctx, f.app.S, nil, f.app.NotifyMessenger, d)
		}); err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		w.WriteHeader(204)
	})
	// The evening's import over: the templates that run by themselves start,
	// and are told about when they are done (screening-auto.cjs). ?late=1 is
	// the morning after instead.
	mux.HandleFunc("POST /__qa/auto", func(w http.ResponseWriter, r *http.Request) {
		db, ctx := f.app.S.DB, r.Context()
		deliver := func(ctx context.Context, d notify.Delivery) (notify.Delivery, error) {
			return notify.Deliver(ctx, f.app.S, nil, f.app.NotifyMessenger, d)
		}
		err := func() error {
			if _, err := db.Exec(ctx, `UPDATE screening_auto SET last_date=NULL,last_state=''`); err != nil {
				return err
			}
			day, deadline, err := notify.AutoDay(ctx, f.app.S, store.TaipeiNow())
			if err != nil {
				return err
			}
			if r.URL.Query().Get("late") == "" {
				deadline = deadline.Add(-10 * time.Hour)
			}
			if r.URL.Query().Get("missing") != "" {
				// As if the day's prices had not come, for this look only.
				if _, err = db.Exec(ctx, `ALTER TABLE prices RENAME TO prices_kept; CREATE VIEW prices AS SELECT * FROM prices_kept WHERE date<'`+day+`'`); err != nil {
					return err
				}
				defer db.Exec(context.WithoutCancel(ctx), `DROP VIEW prices; ALTER TABLE prices_kept RENAME TO prices`)
			}
			if err = (&notify.Worker{S: f.app.S}).AutoScreens(ctx, deadline, deliver); err != nil {
				return err
			}
			for range 100 {
				var open int
				if err = db.QueryRow(ctx, `SELECT count(*) FROM jobs WHERE kind='screening' AND state IN ('queued','running','waiting')`).Scan(&open); err != nil {
					return err
				}
				if open == 0 {
					break
				}
				time.Sleep(200 * time.Millisecond)
			}
			return notify.Tasks(ctx, f.app.S, deliver)
		}()
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		w.WriteHeader(204)
	})
	mux.HandleFunc("POST /__qa/finish", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204); once.Do(func() { close(done) }) })
	server := &http.Server{Addr: "127.0.0.1:8081", Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		if err := server.ListenAndServe(); err != http.ErrServerClosed {
			t.Log(err)
			once.Do(func() { close(done) })
		}
	}()
	t.Log("Site preview ready on http://127.0.0.1:8081/__qa/enter")
	// PREVIEW_MINUTES keeps the server up longer for a long audit (default 60).
	minutes := 60
	if n, e := strconv.Atoi(os.Getenv("PREVIEW_MINUTES")); e == nil && n > 0 {
		minutes = n
	}
	select {
	case <-done:
	case <-time.After(time.Duration(minutes) * time.Minute):
	}
	server.Shutdown(context.Background())
}
