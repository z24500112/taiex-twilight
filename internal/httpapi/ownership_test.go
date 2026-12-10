package httpapi

import (
	"math"
	"testing"
)

// The holder table of 6182 (合晶) on 2026-12-08: the trust estimate starts
// from the funds' report of the complete 2026 Q3 (412,699,000 at the close of
// 133) and adds the later net buying; the dealer estimate is the running net
// buying floored at zero; directors come from the October report, whose month
// has ended, in whole lots and without the juristic director's representative;
// the share count is the latest TDCC holder table's total within three weeks,
// else the exchange's issued count; the margin detail is the day's own.
func TestOwnershipHolderTableAPI(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('6182','合晶','tpex','stock');
 INSERT INTO calendar(market,date,is_open,source) VALUES('all','2026-09-29',true,'test'),('all','2026-09-30',true,'test'),('all','2026-10-01',true,'test'),('all','2026-12-08',true,'test');
 INSERT INTO prices(symbol,date,close,volume,market,source,revision) VALUES('6182','2026-06-30',123,1,'tpex','test',1),('6182','2026-09-30',133,1,'tpex','test',1);
 INSERT INTO shares(symbol,date,issued,source,revision) VALUES('6182','2026-09-01',639804347,'test',1);
 INSERT INTO institutional(symbol,date,trust_buy,trust_sell,dealer_buy,dealer_sell,foreign_buy,foreign_sell,source,revision) VALUES
  ('6182','2026-09-29',5000,0,10000,0,0,0,'test',1),('6182','2026-09-30',0,3000,0,30000,0,0,'test',1),
  ('6182','2026-10-01',0,2000000,100000,0,0,0,'test',1),('6182','2026-12-08',0,31000,814000,0,0,0,'test',1);
 INSERT INTO sitca_imports(quarter_end,company,imported_at) VALUES('2026-09-30','A0005',now()),('2026-09-30','A0016',now()),('2026-06-30','A0005',now()),('2026-06-30','A0016',NULL);
 INSERT INTO sitca_fund_holdings(quarter_end,company,fund,symbol,kind,amount,revision) VALUES
  ('2026-09-30','A0005','元大富櫃50基金','6182','國內上櫃',13699000,1),('2026-09-30','A0005','元大卓越基金','6182','國內上櫃',172900000,1),
  ('2026-09-30','A0016','群益店頭市場基金','6182','國內上櫃',226100000,1),('2026-06-30','A0005','元大卓越基金','6182','國內上櫃',999000000,1);
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
  ('TaiwanStockShareholding','6182','2026-12-08','x','{"ForeignInvestmentShares":151807839}',1),
  ('TaiwanStockMarginPurchaseShortSale','6182','2026-12-08','x','{"MarginPurchaseTodayBalance":31755,"ShortSaleTodayBalance":584,"MarginPurchaseBuy":246,"MarginPurchaseSell":529,"MarginPurchaseCashRepayment":53,"MarginPurchaseYesterdayBalance":32091,"MarginPurchaseLimit":159951}',1),
  ('MOPSInsiderHoldings','6182','2026-10-31','holdings','{"published_on":"2026-11-20","lines":[{"title":"董事長本人","name":"焦平海","shares":13064185,"related":10527},{"title":"董事本人","name":"華榮","shares":8761009,"related":0},{"title":"獨立董事本人","name":"丙","shares":34838,"related":0},{"title":"董事之法人代表人","name":"丁","shares":124,"related":0},{"title":"副總經理本人","name":"戊","shares":870902,"related":0}]}',1),
  ('MOPSInsiderHoldings','6182','2026-09-30','holdings','{"published_on":"2026-10-20","published_estimated":true,"lines":[{"title":"董事長本人","name":"焦平海","shares":13000000,"related":0}]}',1),
  ('TaiwanStockHoldingSharesPer','6182','2026-11-27','16','{"HoldingSharesLevel":"total","people":1,"unit":641713701}',1),
  ('TaiwanStockHoldingSharesPer','6182','2026-12-04','15','{"HoldingSharesLevel":"差異數調整（說明4）","people":1,"unit":-2000}',1),
  ('TaiwanStockHoldingSharesPer','6182','2026-12-04','16','{"HoldingSharesLevel":"total","people":1,"unit":641774123}',1);`)
	get := func(day string) map[string]any {
		code, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/indicators/6182/ownership?start="+day+"&end="+day, nil)
		if code != 200 || len(out["items"].([]any)) != 1 {
			t.Fatal(code, out)
		}
		return out["items"].([]any)[0].(map[string]any)
	}
	balance := func(p map[string]any, id string) any {
		for _, c := range p["categories"].([]any) {
			if c := c.(map[string]any); c["id"] == id {
				return c["balance_lots"]
			}
		}
		t.Fatal("no category", id)
		return nil
	}
	p := get("2026-12-08")
	if balance(p, "trust") != float64(1072) || p["trust_base_quarter"] != "2026-09-30" || balance(p, "dealer") != float64(914) || p["hold_since"] != "2026-09-29" {
		t.Fatal("trust/dealer", p)
	}
	if balance(p, "directors") != float64(21860) || p["directors_month"] != "2026-10" || p["directors_published"] != "2026-11-20" || p["directors_published_estimated"] != false {
		t.Fatal("directors", p)
	}
	if p["margin_buy"] != float64(246) || p["margin_sell"] != float64(529) || p["margin_cash_repayment"] != float64(53) || p["margin_yesterday"] != float64(32091) || p["margin_limit"] != float64(159951) {
		t.Fatal("margin detail", p)
	}
	if p["issued"] != float64(641774123) || p["shares_date"] != "2026-12-04" || p["shares_source"] != "集保戶股權分散表合計股數" {
		t.Fatal("share count", p)
	}
	if other := balance(p, "other").(float64); math.Abs(other-(641774.123-151807.839-1072-914-31755-584)) > 1e-6 {
		t.Fatal("other", other)
	}
	// The app's count: the week before the latest table, rounded to 100 lots.
	app := p["app"].(map[string]any)
	if p["app_issued"] != float64(641700000) || app["issued"] != float64(641700000) || app["shares_date"] != "2026-11-27" {
		t.Fatal("app share count", p)
	}
	for _, c := range app["categories"].([]any) {
		c := c.(map[string]any)
		if c["id"] == "other" && math.Abs(c["balance_lots"].(float64)-(641700-151807.839-1072-914-31755-584)) > 1e-6 {
			t.Fatal("app other", c)
		}
		if c["id"] == "foreign" && math.Abs(c["ratio"].(float64)-151807.839/641700) > 1e-12 {
			t.Fatal("app foreign ratio", c)
		}
	}
	// Before the quarter's report applies, the trust estimate is the running
	// net buying; the incomplete Q2 report is not used.
	p = get("2026-09-29")
	if balance(p, "trust") != float64(5) || p["trust_base_quarter"] != "" || balance(p, "directors") != nil {
		t.Fatal("before the anchor", p)
	}
	p = get("2026-10-01")
	if balance(p, "trust") != float64(1103) || balance(p, "directors") != float64(13000) || p["directors_published_estimated"] != true {
		t.Fatal("after the anchor", p)
	}
	// No holder table within three weeks: the exchange's count.
	if p["issued"] != float64(639804347) || p["shares_source"] != "test" || p["app_issued"] != float64(639800000) || p["app_shares_date"] != "2026-09-01" {
		t.Fatal("share count fallback", p)
	}
}

// The trust estimate with the ETFs' small positions: 0050 holds 3665 at
// 0.43% of net assets on MOPS, below IN2630's 1% cut-off. Its net assets come
// from the IN2630 positions it matches (2330 565.1 million at 56.51%: 1
// billion), so 3665 adds 4.3 million, 4.3 lots at 1,000. A MOPS fund that
// matches no IN2630 fund adds nothing.
func TestOwnershipTrustETFBase(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('3665','貿聯','twse','stock');
 INSERT INTO calendar(market,date,is_open,source) VALUES('all','2026-09-30',true,'test'),('all','2026-10-01',true,'test');
 INSERT INTO prices(symbol,date,close,volume,market,source,revision) VALUES('3665','2026-09-30',1000,1,'twse','test',1),('3665','2026-10-01',1010,1,'twse','test',1);
 INSERT INTO institutional(symbol,date,trust_buy,trust_sell,dealer_buy,dealer_sell,foreign_buy,foreign_sell,source,revision) VALUES
  ('3665','2026-09-30',0,0,0,0,0,0,'test',1),('3665','2026-10-01',2000,0,0,0,0,0,'test',1);
 INSERT INTO sitca_imports(quarter_end,company,imported_at) VALUES('2026-09-30','A0005',now());
 INSERT INTO sitca_fund_holdings(quarter_end,company,fund,symbol,kind,amount,nav_percent,revision) VALUES
  ('2026-09-30','A0005','元大台灣卓越50基金','2330','國內上市',565100000,56.51,1),('2026-09-30','A0005','元大台灣卓越50基金','2317','國內上市',50000000,5.00,1),
  ('2026-09-30','A0005','元大台灣高股息基金','2317','國內上市',90000000,3.00,1);
 INSERT INTO etf_quarter_holdings(quarter_end,company,fund,symbol,ratio,revision) VALUES
  ('2026-09-30','A00005','元大台灣卓越50證券投資信託基金','2330',56.51,1),('2026-09-30','A00005','元大台灣卓越50證券投資信託基金','2317',5.00,1),
  ('2026-09-30','A00005','元大台灣卓越50證券投資信託基金','3665',0.43,1),
  ('2026-09-30','A00005','元大摩臺證券投資信託基金','2317',4.10,1),('2026-09-30','A00005','元大摩臺證券投資信託基金','3665',0.60,1);
 INSERT INTO etf_issuer_holdings(trade_date,issuer,ticker,fund,symbol,shares,nav,revision) VALUES('2026-09-30','yuanta','0050','元大台灣卓越50證券投資信託基金','3665',4108296,1e9,1);`)
	code, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/indicators/3665/ownership?start=2026-10-01&end=2026-10-01", nil)
	if code != 200 {
		t.Fatal(code, out)
	}
	p := out["items"].([]any)[0].(map[string]any)
	// The table's trust is the base with the ETFs' small positions; IN2630
	// alone is kept apart.
	if math.Abs(p["trust_hold"].(float64)-6.3) > 1e-9 || p["trust_hold_sitca"] != float64(2) || p["trust_base_quarter"] != "2026-09-30" {
		t.Fatal("trust", p["trust_hold"], p["trust_hold_sitca"], p["trust_base_quarter"])
	}
	for _, c := range p["categories"].([]any) {
		if c := c.(map[string]any); c["id"] == "trust" && math.Abs(c["balance_lots"].(float64)-6.3) > 1e-9 {
			t.Fatal("trust row", c)
		}
	}
	// The issuer's portfolio counts 0050's 3665 by share instead: 4,108,296.
	if math.Abs(p["trust_hold_issuer"].(float64)-4110.296) > 1e-6 {
		t.Fatal("issuer", p["trust_hold_issuer"])
	}
}

// An ETF that MOPS's quarterly reports leave out has its issuer's portfolio
// named after its IN2630 fund: in the issuer base it replaces that fund's
// amount. 2317 at 100: the two IN2630 funds hold 500 and 900 lots; 元大台灣
// 高股息's portfolio holds 1,234,000 shares instead of its 900 lots.
func TestOwnershipTrustIssuerOfAnIN2630Fund(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2317','鴻海','twse','stock');
 INSERT INTO calendar(market,date,is_open,source) VALUES('all','2026-09-30',true,'test'),('all','2026-10-01',true,'test');
 INSERT INTO prices(symbol,date,close,volume,market,source,revision) VALUES('2317','2026-09-30',100,1,'twse','test',1),('2317','2026-10-01',101,1,'twse','test',1);
 INSERT INTO institutional(symbol,date,trust_buy,trust_sell,dealer_buy,dealer_sell,foreign_buy,foreign_sell,source,revision) VALUES
  ('2317','2026-09-30',0,0,0,0,0,0,'test',1),('2317','2026-10-01',2000,0,0,0,0,0,'test',1);
 INSERT INTO sitca_imports(quarter_end,company,imported_at) VALUES('2026-09-30','A0005',now());
 INSERT INTO sitca_fund_holdings(quarter_end,company,fund,symbol,kind,amount,nav_percent,revision) VALUES
  ('2026-09-30','A0005','元大台灣卓越50基金','2317','國內上市',50000000,5.00,1),('2026-09-30','A0005','元大台灣高股息基金','2317','國內上市',90000000,3.00,1);
 INSERT INTO etf_issuer_holdings(trade_date,issuer,ticker,fund,symbol,shares,nav,revision) VALUES
  ('2026-09-30','yuanta','0056','元大台灣高股息基金','2317',1234000,1e9,1),('2026-09-30','sinopac','00888','永豐台灣ESG永續優質ETF基金','2317',777000,1e9,1);`)
	code, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/indicators/2317/ownership?start=2026-10-01&end=2026-10-01", nil)
	if code != 200 {
		t.Fatal(code, out)
	}
	p := out["items"].([]any)[0].(map[string]any)
	// The reported base: 500 + 900 lots, then 2 bought. A portfolio named
	// after no fund of the quarter's reports (00888 here) changes nothing.
	if p["trust_hold"] != float64(1402) || p["trust_hold_issuer"] != float64(1736) {
		t.Fatal("trust", p["trust_hold"], "issuer", p["trust_hold_issuer"])
	}
}

// The dealers' running sum starts at the exchange's dealer tables before the
// institutional history: 5 lots bought on 2012-04-27, 2 sold on 2012-05-02.
func TestOwnershipDealerHistory(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock');
 INSERT INTO calendar(market,date,is_open,source) VALUES('all','2012-05-02',true,'test');
 INSERT INTO prices(symbol,date,close,volume,market,source,revision) VALUES('2330','2012-05-02',80,1,'twse','test',1);
 INSERT INTO institutional(symbol,date,trust_buy,trust_sell,dealer_buy,dealer_sell,foreign_buy,foreign_sell,source,revision) VALUES('2330','2012-05-02',1000,0,0,2000,0,0,'test',1);
 INSERT INTO dealer_history(symbol,date,dealer_buy,dealer_sell) VALUES('2330','2012-04-27',5000,0),('2330','2012-05-02',9000,0);`)
	code, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/indicators/2330/ownership?start=2012-05-02&end=2012-05-02", nil)
	if code != 200 {
		t.Fatal(code, out)
	}
	p := out["items"].([]any)[0].(map[string]any)
	// The day the institutional history has is not counted twice.
	if p["dealer_hold"] != float64(3) || p["hold_since"] != "2012-04-27" || p["trust_hold"] != float64(1) {
		t.Fatal(p["dealer_hold"], p["hold_since"], p["trust_hold"])
	}
}
