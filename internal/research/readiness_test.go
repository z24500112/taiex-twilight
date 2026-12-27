package research

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"twstock/internal/store"
)

// Every field a member can put in a condition has a source to check, or is
// one of those that need none.
func TestReadinessSourceOfEveryField(t *testing.T) {
	known := map[string]bool{"": true}
	for _, s := range readinessSources {
		known[s.ID] = true
	}
	for _, f := range Fields {
		if !known[readinessSourceOf(f)] {
			t.Error(f.ID, readinessSourceOf(f))
		}
		if FieldDataset[f.ID] != "" && f.Implemented && f.Frequency != "published" && readinessSourceOf(f) == "price" {
			t.Error(f.ID, "reads", FieldDataset[f.ID], "but is taken for a price")
		}
	}
	for id, want := range map[string]string{"close": "price", "k": "price", "volume_sma5_lots": "price", "foreign_net_lots5": "institution", "foreign_capital5": "institution",
		"trust_days": "institution", "broker_net": "broker", "broker_net_lots5": "broker", "m5": "broker", "broker_interval_lots5": "branch", ForeignTrustID(5, true): "rank",
		wholeChipID("broker", 5, false): "branch", wholeChipID("trust", 5, false): "institution", "margin_change": "margin", "bank_net": "bank", "lending": "lending", "per": "valuation",
		"market_value": "market_value", "foreign_holding": "shareholding", "large_holder": "holder", "taiex_sma20": "index", "intraday_price": "minute", "daytrade_eligible": "daytrade",
		"industry_share5": "flow", "industry_inst5_rank": "flow_institution", "industry_broker5": "flow_broker", "revenue": "", "listing_days": "", "suspended": "", "position_return": ""} {
		f, ok := FieldByID(id)
		if !ok || readinessSourceOf(f) != want {
			t.Error(id, ok, readinessSourceOf(f), want)
		}
	}
}

func TestCheckReadiness(t *testing.T) {
	s := intradayStore(t)
	ctx := context.Background()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	// Forty stocks from Monday 12-07 to Tuesday 12-22; on the 22nd the day's
	// prices and institutions are in, 主力 for ten stocks and margin for none.
	// Six more had no institutional trading on the days before; whether they
	// had any on the 22nd is told later in the evening.
	exec(`INSERT INTO instruments(symbol,name,market,kind) SELECT (9000+n)::text,'示範'||n,'twse','stock' FROM generate_series(1,40) n;
	INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,true,'test' FROM generate_series('2026-12-07'::date,'2026-12-22','1 day') d WHERE extract(isodow FROM d)<6;
	INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision) SELECT i.symbol,c.date,50,51,49,50,1000,50000,0,'twse','test',1 FROM instruments i,calendar c WHERE i.symbol BETWEEN '9001' AND '9040';
	INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,source,revision) SELECT symbol,date,1,0,1,0,'test',1 FROM prices;
	INSERT INTO instruments(symbol,name,market,kind) SELECT (9040+n)::text,'示範'||(40+n),'twse','stock' FROM generate_series(1,6) n;
	INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,source,revision) SELECT i.symbol,c.date,0,0,0,0,'official_check',1 FROM instruments i,calendar c WHERE i.symbol>'9040' AND i.symbol<'9047' AND c.date<'2026-12-22';
	INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) SELECT symbol,date,1,0,15,'test',1 FROM prices WHERE date<'2026-12-22' OR symbol<='9010';
	INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockMarginPurchaseShortSale',symbol,date,'r','{}',1 FROM prices WHERE date<'2026-12-22';
	INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT DISTINCT 'TaiwanStockHoldingSharesPer',symbol,'2026-12-18'::date,'r','{}'::jsonb,1 FROM prices;
	INSERT INTO official_minute_days(symbol,date,row_count,revision) SELECT symbol,date,266,1 FROM prices WHERE date<'2026-12-21' OR symbol<='9005';
	INSERT INTO postclose_days(day,starts_at) VALUES('2026-12-22','2026-12-22 15:10+08');
	INSERT INTO postclose_days(day,starts_at,finished_at) VALUES('2026-12-21','2026-12-21 15:10+08','2026-12-22 03:00+08');
	INSERT INTO postclose_releases(day,source,dataset,name,due_at) VALUES('2026-12-22','chips','chip-market-daily','籌碼','2026-12-22 19:00+08'),
	 ('2026-12-22','stock','TaiwanStockMarginPurchaseShortSale','融資','2026-12-22 21:10+08'),('2026-12-21','minute','TaiwanStockKBar','分鐘','2026-12-21 16:00+08')`)
	at := func(clock string) time.Time {
		v, err := time.ParseInLocation("2006-01-02 15:04", clock, store.TaipeiNow().Location())
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	need := func(start, end string, newest bool, fields ...string) ReadinessNeed {
		n := ReadinessNeed{Fields: map[string]bool{}, Start: start, End: end, Newest: newest}
		for _, f := range fields {
			n.Fields[f] = true
		}
		return n
	}
	check := func(n ReadinessNeed, clock string) Readiness {
		t.Helper()
		out, err := CheckReadiness(ctx, s, n, at(clock))
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	text := func(v any) string { b, _ := json.Marshal(v); return string(b) }

	// What the conditions do not read is not mentioned.
	if r := check(need("2026-12-22", "2026-12-22", true, "close", "foreign_net_lots5", "large_holder"), "2026-12-22 20:10"); len(r.Items) != 0 || r.Wanted != "" || r.Complete != "" || r.End != "2026-12-22" {
		t.Fatal(text(r))
	}
	// 主力 is under way, margin comes later; the 21st has everything.
	r := check(need("2026-12-01", "2026-12-22", true, "broker_net_lots5", "m1", "margin_change"), "2026-12-22 20:10")
	if len(r.Items) != 2 || r.Complete != "2026-12-21" || r.Start != "2026-12-01" {
		t.Fatal(text(r))
	}
	broker, margin := r.Items[0], r.Items[1]
	if broker.ID != "broker" || text(broker.Days) != `[{"date":"2026-12-22","have":10,"expected":40,"state":"importing"}]` || len(broker.Fields) != 2 {
		t.Fatal(text(broker))
	}
	if margin.ID != "margin" || text(margin.Days) != `[{"date":"2026-12-22","have":0,"expected":40,"state":"waiting","due_at":"2026-12-22T21:10:00+08:00"}]` {
		t.Fatal(text(margin))
	}
	// A run that ends before does not need the 22nd.
	if r = check(need("2026-12-14", "2026-12-21", false, "broker_net_lots5", "margin_change"), "2026-12-22 20:10"); len(r.Items) != 0 {
		t.Fatal(text(r))
	}
	// 盤中價 conditions take the day before's daily values, and the day's own
	// minutes, which are two days behind.
	n := need("2026-12-22", "2026-12-22", true, "broker_net_lots5", "intraday_price")
	n.Earlier = true
	r = check(n, "2026-12-22 20:10")
	if len(r.Items) != 1 || r.Items[0].ID != "minute" || r.Complete != "2026-12-18" ||
		text(r.Items[0].Days) != `[{"date":"2026-12-21","have":5,"expected":40,"state":"finished"},{"date":"2026-12-22","have":5,"expected":40,"state":"unknown"}]` {
		t.Fatal(text(r))
	}
	// On live quotes, neither.
	n.Live = true
	if r = check(n, "2026-12-22 11:00"); len(r.Items) != 0 || r.End != "2026-12-22" {
		t.Fatal(text(r))
	}
	// The morning after, the newest day is the day before: nothing is late
	// until the close, and then today's prices are not in.
	if r = check(need("2026-12-22", "2026-12-22", true, "close"), "2026-12-23 13:29"); r.Wanted != "" {
		t.Fatal(text(r))
	}
	if r = check(need("2026-12-22", "2026-12-22", true, "close"), "2026-12-23 13:30"); r.Wanted != "2026-12-23" || r.End != "2026-12-22" || len(r.Items) != 0 {
		t.Fatal(text(r))
	}
	if r = check(need("2026-12-22", "2026-12-22", false, "close"), "2026-12-23 15:00"); r.Wanted != "" { // that day was asked for
		t.Fatal(text(r))
	}
	exec(`INSERT INTO market_holidays(date,description) VALUES('2026-12-23','示範假日')`)
	if r = check(need("2026-12-22", "2026-12-22", true, "close"), "2026-12-23 15:00"); r.Wanted != "" {
		t.Fatal(text(r))
	}
	// 集保's table of a week is due on its Saturday, for a run that reaches
	// the week's end; an earlier one reads the week before.
	exec(`INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,true,'test' FROM generate_series('2026-12-24'::date,'2026-12-25','1 day') d;
	INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision) SELECT symbol,d,50,51,49,50,1000,50000,0,'twse','test',1 FROM (SELECT DISTINCT symbol FROM prices) p,generate_series('2026-12-24'::date,'2026-12-25','1 day') d`)
	holder := func(end, clock string) int {
		t.Helper()
		r := check(need(end, end, false, "large_holder"), clock)
		if len(r.Items) == 1 && (r.Items[0].ID != "holder" || r.Items[0].Note == "" || r.Complete != "") {
			t.Fatal(text(r))
		}
		return len(r.Items)
	}
	if holder("2026-12-25", "2026-12-25 20:00") != 0 || holder("2026-12-25", "2026-12-26 12:00") != 1 || holder("2026-12-22", "2026-12-26 12:00") != 0 {
		t.Fatal("集保")
	}
	// Long after, a gap is not an import under way.
	if r = check(need("2026-12-22", "2026-12-22", false, "margin_change"), "2027-01-05 12:00"); len(r.Items) != 0 {
		t.Fatal(text(r))
	}
}

// A strategy's fields are those of every set and of the screening its pool
// follows; 當沖 reads minutes and the day before's daily values.
func TestReadinessNeeds(t *testing.T) {
	c := func(id string) Condition {
		return Condition{Op: "gt", Left: Operand{Field: id}, Right: Operand{Value: 0.}}
	}
	screen := DefaultScreen()
	screen.Condition = c("bank_net")
	d := DefaultDefinition()
	d.Type = "short"
	d.Sets = []ConditionSet{{Entry: c("broker_net"), Exit: c("close")}, {Entry: c("per"), Exit: c("margin_change")}}
	d.Screen = &PoolScreen{Definition: &screen}
	n := StrategyNeed(d, "2026-12-01", "2026-12-22", true)
	for _, id := range []string{"broker_net", "close", "per", "margin_change", "bank_net"} {
		if !n.Fields[id] {
			t.Error(id)
		}
	}
	if n.Earlier || n.Fields["intraday_price"] {
		t.Error("a daily strategy")
	}
	d.Type = "intraday"
	if n = StrategyNeed(d, "2026-12-01", "2026-12-22", true); !n.Earlier || !n.Fields["intraday_price"] {
		t.Error("當沖")
	}
	screen.Condition = Condition{Op: "gt", Left: Operand{Field: "intraday_price", At: "10:00"}, Right: Operand{Value: 0.}}
	if !ScreenNeed(screen, "", "", true, false).Earlier {
		t.Error("盤中價")
	}
}

// A whole market is counted by a sample first; a day that seems short is told
// in the market's own numbers.
func TestReadinessOfAWholeMarket(t *testing.T) {
	s := intradayStore(t)
	ctx := context.Background()
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) SELECT 'S'||n,'示範'||n,'twse','stock' FROM generate_series(1,1000) n;
	INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,true,'test' FROM generate_series('2026-12-14'::date,'2026-12-22','1 day') d WHERE extract(isodow FROM d)<6;
	INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision) SELECT i.symbol,c.date,50,51,49,50,1000,50000,0,'twse','test',1 FROM instruments i,calendar c WHERE i.symbol LIKE 'S%';
	INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockPER',symbol,date,'r','{}',1 FROM prices WHERE date<'2026-12-22' AND substr(symbol,2)::int<=900 OR date='2026-12-22' AND substr(symbol,2)::int<=300;
	INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockMarketValue',symbol,date,'r','{}',1 FROM prices`); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 22, 20, 0, 0, 0, store.TaipeiNow().Location())
	r, err := CheckReadiness(ctx, s, ReadinessNeed{Fields: map[string]bool{"per": true, "market_value": true}, End: "2026-12-22", Newest: true}, now)
	if err != nil || len(r.Items) != 1 || r.Items[0].ID != "valuation" || len(r.Items[0].Days) != 1 || r.Complete != "2026-12-21" {
		t.Fatal(r, err)
	}
	if day := r.Items[0].Days[0]; day.Have != 300 || day.Expected != 900 {
		t.Fatal(day)
	}
}
