package httpapi

import (
	"context"
	"net/http"
	"net/url"
	"os"
	"sync"
	"testing"
	"time"
	"twstock/internal/research"
)

// Explicitly opt-in, disposable schema with fixture identities. Never compiled
// into the production executable and never reads production market data/tokens.
func TestChartNavigationPreview(t *testing.T) {
	if os.Getenv("CHART_PREVIEW") != "1" {
		t.Skip("opt-in chart browser acceptance")
	}
	f := recoverySetup(t)
	workerContext, cancelWorker := context.WithCancel(context.Background())
	workerDone := make(chan error, 1)
	go func() { workerDone <- (research.ScreenWorker{S: f.app.S}).Run(workerContext) }()
	defer func() { cancelWorker(); <-workerDone }()
	f.app.WebDir = "/preview-web"
	// PREVIEW_WEB_DIR serves a build from another place, as TestSitePreview does.
	if dir := os.Getenv("PREVIEW_WEB_DIR"); dir != "" {
		f.app.WebDir = dir
	}
	f.app.AdditionalOrigins = append(f.app.AdditionalOrigins, "http://127.0.0.1:8081", "http://localhost:8081")
	f.sql(t, `UPDATE users SET role='member' WHERE id=$1`, f.uid)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('2330','圖表驗收普通股','twse','stock','2000-01-01'),('0050','圖表驗收ETF','twse','etf','2000-01-01');
	INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,true,'test' FROM generate_series(current_date-600,current_date,'1 day')d WHERE extract(isodow from d)<6;
	INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision) SELECT i.symbol,c.date,100+20*sin(extract(doy from c.date)/12),104+20*sin(extract(doy from c.date)/12),96+20*sin(extract(doy from c.date)/12),102+20*sin(extract(doy from c.date)/12),1000123,100000000,2,'twse','test',1 FROM calendar c CROSS JOIN instruments i;
	INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,source,revision) SELECT symbol,date,100,2100,1100,100,'test',2 FROM prices;
	INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) SELECT symbol,date,2000,1000,15,'test',2 FROM prices;
	INSERT INTO shares(symbol,date,issued,source,revision) SELECT symbol,current_date-600,10000000,'test',3 FROM instruments;
	INSERT INTO signals(symbol,date,profile,rule_id,revision,list_signal,direction,status,missing,metrics,evidence)
	SELECT '2330',date,'finmind',(SELECT max(id) FROM rules),1,'none','neutral','complete','[]',
	       jsonb_build_object('f',extract(day from date)/100),'{}' FROM calendar;
	INSERT INTO official_minutes(symbol,date,minute,session,open,high,low,close,volume,revision) SELECT '2330',d::date,d+interval '9 hour'+m*interval '1 minute','regular',100+sin(m/5.0),102+sin(m/5.0),98+sin(m/5.0),101+sin(m/5.0),1000+m*10,1 FROM generate_series(current_date-4,current_date,'1 day')d CROSS JOIN generate_series(0,270)m WHERE m NOT BETWEEN 50 AND 54;
	INSERT INTO official_minute_days(symbol,date,row_count,revision) SELECT '2330',d,266,1 FROM generate_series(current_date-4,current_date,'1 day')d;`)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
 SELECT 'TaiwanStockShareholding','2330',date,'foreign',jsonb_build_object('date',date,'ForeignInvestmentShares',4000000+extract(doy from date)*1000,'ForeignInvestmentSharesRatio',40,'NumberOfSharesIssued',10000000),3 FROM calendar;
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
 SELECT 'TaiwanStockMarginPurchaseShortSale','2330',date,'margin',jsonb_build_object('date',date,'MarginPurchaseTodayBalance',100+extract(doy from date),'ShortSaleTodayBalance',5),3 FROM calendar;
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
 SELECT 'TaiwanStockHoldingSharesPer','2330',date,level,jsonb_build_object('date',date,'HoldingSharesLevel',level,'unit',CASE WHEN level='total' THEN 10000000 ELSE 1000000+extract(doy from date)*1000 END,'people',5),3 FROM calendar CROSS JOIN unnest(ARRAY['400,001-600,000','600,001-800,000','800,001-1,000,000','more than 1,000,001','total'])level WHERE extract(isodow from date)=5;`)
	f.sql(t, `INSERT INTO broker_branch_days(symbol,date,row_count,revision) SELECT symbol,date,2,3 FROM prices;
 INSERT INTO broker_branch_daily(symbol,date,branch_id,name,buy,sell,revision) SELECT symbol,date,'A','驗收買方',2000,0,3 FROM prices UNION ALL SELECT symbol,date,'a','驗收賣方',0,500,3 FROM prices;`)
	if os.Getenv("DATA_VIEW_PREVIEW") == "1" {
		f.sql(t, `UPDATE institutional SET foreign_buy=(15000+10000*sin(extract(doy from date)))::bigint,foreign_sell=15000,trust_buy=(10000+8000*sin(extract(doy from date)/3))::bigint,trust_sell=10000,dealer_buy=1000,dealer_sell=1000;
 UPDATE institutional SET dealer_buy=NULL,dealer_sell=NULL WHERE date=current_date-2;
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
 SELECT 'TaiwanStockInstitutionalInvestorsBuySell','2330',c.date,actor,jsonb_build_object('date',c.date,'stock_id','2330','name',actor,'buy',10000,'sell',5000),3 FROM calendar c CROSS JOIN unnest(ARRAY['Foreign_Investor','Foreign_Dealer_Self','Investment_Trust','Dealer_self','Dealer_Hedging'])actor;
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
 SELECT 'TaiwanStockPER','2330',date,'per',jsonb_build_object('date',date,'stock_id','2330','PER',20+sin(extract(doy from date)/20),'PBR',3,'dividend_yield',2),3 FROM calendar;
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
 SELECT 'TaiwanStockMonthRevenue','2330',d,'month',jsonb_build_object('date',d,'stock_id','2330','revenue_year',extract(year from d),'revenue_month',extract(month from d),'revenue',100000000+extract(month from d)*1000000),3 FROM generate_series(date_trunc('month',current_date)-interval '5 year',date_trunc('month',current_date),'1 month')d;
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
 SELECT ds,'2330',d,subject,jsonb_build_object('date',d,'stock_id','2330','type',subject,'origin_name',CASE subject WHEN 'EPS' THEN '每股盈餘' WHEN 'Revenue' THEN '營業收入' WHEN 'TotalAssets' THEN '資產總計' WHEN 'TotalLiabilities' THEN '負債總計' ELSE '財報驗收科目 '||subject END,'value',CASE WHEN subject='EPS' THEN 12.34 ELSE 100000000+extract(month from d)*1000000 END),3 FROM generate_series(date_trunc('quarter',current_date)-interval '5 year',date_trunc('quarter',current_date),'3 month')d CROSS JOIN unnest(ARRAY['TaiwanStockFinancialStatements','TaiwanStockBalanceSheet','TaiwanStockCashFlowsStatement'])ds CROSS JOIN unnest(ARRAY['Revenue','GrossProfit','OperatingIncome','IncomeAfterTaxes','EPS','TotalAssets','TotalLiabilities','Equity','CashFlowsFromOperatingActivities','CashFlowsFromInvestingActivities','CashFlowsFromFinancingActivities','Other'])subject;
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
 SELECT 'TaiwanStockTradingDailyReport','2330',d,b||':'||p,jsonb_build_object('date',d,'stock_id','2330','securities_trader_id','AB'||lpad(b::text,2,'0'),'securities_trader','驗收分點 '||b,'price',p,'buy',CASE WHEN b<11 THEN b*1000 ELSE 1000 END,'sell',CASE WHEN b<11 THEN 1000 ELSE b*1000 END),3 FROM generate_series(current_date-2,current_date,'1 day')d CROSS JOIN generate_series(1,20)b CROSS JOIN generate_series(100,110)p;
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
 ('TaiwanStockDividend','2330',current_date-10,'dividend',jsonb_build_object('date',current_date-10,'stock_id','2330','year',2026,'CashEarningsDistribution',5.5,'CashExDividendTradingDate',current_date+20),3),
 ('TaiwanStockIndustryChain','2330',current_date-20,'industry','{"industry":"半導體","sub_industry":"晶圓製造","stock_id":"2330"}',3),
 ('TaiwanStockActiveETFHolding','00999A',current_date,'2330',jsonb_build_object('date',current_date,'stock_id','00999A','component_stock_id','2330','component_stock_name','圖表驗收普通股','asset_type','stock','currency','TWD','shares',100000,'weight_per',15,'market_value',10000000),3),
 ('TaiwanStockTotalReturnIndex','TAIEX',current_date,'index',jsonb_build_object('date',current_date,'stock_id','TAIEX','price',50000),3);
 `)
	}
	if os.Getenv("INSTITUTION_ROUND_PREVIEW") == "1" {
		f.sql(t, `UPDATE institutional SET foreign_buy=1499,foreign_sell=501,trust_buy=500,trust_sell=1200;`)
	}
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
		http.Redirect(w, r, "/?symbol=2330&mode=daily", http.StatusSeeOther)
	})
	done := make(chan struct{})
	var once sync.Once
	mux.HandleFunc("POST /__qa/finish", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204); once.Do(func() { close(done) }) })
	// Inside its container the fixture listens on :8080. On a machine that
	// runs the site itself that port is the live site's: there, name another
	// address (CHART_PREVIEW_ADDR=127.0.0.1:8081), or the fixture answers
	// http://localhost:8080 over IPv6 in the live site's place.
	addr := os.Getenv("CHART_PREVIEW_ADDR")
	if addr == "" {
		addr = ":8080"
	}
	server := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		if err := server.ListenAndServe(); err != http.ErrServerClosed {
			t.Log(err)
			once.Do(func() { close(done) })
		}
	}()
	t.Log("Chart fixture ready on " + addr)
	select {
	case <-done:
	case <-time.After(45 * time.Minute):
	}
	server.Shutdown(context.Background())
}
