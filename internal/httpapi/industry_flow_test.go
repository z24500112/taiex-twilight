package httpapi

import (
	"context"
	"fmt"
	"math"
	"os"
	"testing"
	"time"

	"twstock/internal/industryflow"
	"twstock/internal/store"
)

// 資金流向: each industry's day from its stocks, computed again when any of
// them changes; months from days; today from the live quotes until the
// official prices are in; and the stocks behind it.
func TestIndustryFlow(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	ctx := context.Background()
	now := store.TaipeiNow()
	day := func(back int) string { return now.AddDate(0, 0, -back).Format(time.DateOnly) }
	today := day(0)
	// Two chip makers, a steel maker, an ETF and an emerging stock over forty
	// days; the steel maker does not trade on the last.
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,industry) VALUES('9001','甲','twse','stock','電子工業'),('9002','乙','tpex','stock','半導體業'),('9003','丙','twse','stock','鋼鐵工業'),('9004','丁','twse','etf',''),('9005','戊','emerging','stock','其他')`)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockInfo','9001',$1::date,'a','{"industry_category":"電子工業"}',1),('TaiwanStockInfo','9001',$1::date,'b','{"industry_category":"半導體業"}',1)`, day(50))
	f.sql(t, `INSERT INTO shares(symbol,date,issued,source,revision) SELECT s,$1::date,n,'test',1 FROM (VALUES('9001',3000000),('9002',1000000),('9003',5000000),('9004',1),('9005',1)) x(s,n)`, day(60))
	f.sql(t, `INSERT INTO calendar(market,date,is_open,source) SELECT 'all',$1::date-n,true,'test' FROM generate_series(0,40) n`, today)
	f.sql(t, `INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision)
		SELECT x.s,$1::date-n,x.c,x.c,x.c,x.c,x.v,x.v*x.c,x.d,x.m,'test',1 FROM generate_series(1,40) n,(VALUES('9001',110,1000000,10,'twse'),('9002',45,2000000,-5,'tpex'),('9003',20,500000,0,'twse'),('9004',30,9000000,1,'twse'),('9005',9,9000000,1,'emerging')) x(s,c,v,d,m)`, today)
	f.sql(t, `UPDATE prices SET volume=0,amount=0,change=0 WHERE symbol='9003' AND date=$1::date`, day(1))
	f.sql(t, `INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision) SELECT symbol,date,30000,10000,0,5000,1000,0,'test',1 FROM prices WHERE symbol IN ('9001','9002','9003')`)
	f.sql(t, `INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) SELECT symbol,date,100000,0,15,'test',1 FROM prices WHERE symbol IN ('9001','9002','9003') AND date<$1::date`, day(1))
	sync := func() {
		t.Helper()
		if err := industryflow.Sync(ctx, f.app.S, today, time.Minute); err != nil {
			t.Fatal(err)
		}
	}
	sync()
	get := func(path string, want int) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/industry-flow"+path, nil)
		if status != want {
			t.Fatal(path, status, out)
		}
		return out
	}
	near := func(what string, got any, want float64) {
		t.Helper()
		if v, ok := got.(float64); !ok || math.Abs(v-want) > 1e-3 {
			t.Fatalf("%s: %v, want %v", what, got, want)
		}
	}
	out := get("", 200)
	frames := out["frames"].([]any)
	if names := out["industries"].([]any); len(names) != 2 || names[0] != "半導體業" || names[1] != "鋼鐵工業" || len(frames) != 40 || out["unit"] != "day" {
		t.Fatal(out["industries"], len(frames))
	}
	last, before := frames[39].(map[string]any), frames[38].(map[string]any)
	if last["date"] != day(1) || last["values"].([]any)[1] != nil {
		t.Fatal(last)
	}
	// 3 million shares from 100 to 110 and one million from 50 to 45: 25 of
	// 350 million. The foreign investors' 20,000 shares at 110 and at 45.
	chips := before["values"].([]any)[0].([]any)
	for i, want := range []float64{200, 7.143, 3, -1, 0, 16, 1, 1, 2} {
		near(fmt.Sprint("chips ", i), chips[i], want)
	}
	// The brokers of the last day are not in yet; its institutions are.
	if v := last["values"].([]any)[0].([]any); v[5] != nil || v[2] == nil {
		t.Fatal(v)
	}
	f.sql(t, `INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) VALUES('9001',$1::date,0,50000,15,'test',2),('9002',$1::date,0,0,15,'test',2)`, day(1))
	sync()
	near("late brokers", get("", 200)["frames"].([]any)[39].(map[string]any)["values"].([]any)[0].([]any)[5], -6)
	// Nothing changed: nothing is computed again.
	f.sql(t, `UPDATE industry_flow_marks SET computed_at='2020-01-01'`)
	sync()
	if n := f.count(t, `SELECT count(*) FROM industry_flow_marks WHERE computed_at>'2020-01-01'`); n != 0 {
		t.Fatal("computed again", n)
	}
	// An old day filled in later is found as well, in its turn.
	f.sql(t, `UPDATE institutional SET foreign_buy=1000000,revision=9 WHERE symbol='9003' AND date=$1::date`, day(35))
	for range 3 {
		sync()
	}
	if n := f.count(t, `SELECT count(*) FROM industry_flow_marks WHERE computed_at>'2020-01-01'`); n != 1 {
		t.Fatal("an old day's change", n)
	}

	// Months: their days added up, their moves one after another.
	months := get("?unit=month", 200)["frames"].([]any)
	days := 0.
	for _, m := range months {
		v := m.(map[string]any)
		n := v["days"].(float64)
		days += n
		first := v["values"].([]any)[0].([]any)
		near("month's trading", first[0], 200*n)
		if want := (math.Pow(1+25./350, n) - 1) * 100; math.Abs(first[1].(float64)-want) > 0.01*math.Max(1, want) {
			t.Fatal(v["date"], first[1], want)
		}
	}
	if days != 40 || len(months) < 2 {
		t.Fatal(days, len(months))
	}
	get("?unit=week", 400)

	// Today: nothing, then the live quotes, then the day's own.
	if out = get("/today", 200); out["frame"] != nil || out["today"] != today {
		t.Fatal(out)
	}
	f.sql(t, `INSERT INTO realtime_quotes(symbol,trading_date,source_time,fetched_at,payload) SELECT s,$1::date,$2,$2,jsonb_build_object('total_amount',a,'close',c,'change',d,'change_rate',1.5) FROM (VALUES('9001',50000000,121,11),('9003',10000000,20,0),('9004',9000000,1,1)) x(s,a,c,d)`, today, now)
	frame := get("/today", 200)["frame"].(map[string]any)
	live := frame["values"].(map[string]any)["半導體業"].([]any)
	if frame["live"] != true || live[2] != nil || len(frame["values"].(map[string]any)) != 2 {
		t.Fatal(frame)
	}
	near("live trading", live[0], 50)
	near("live move", live[1], 10)
	stocks := get("/stocks?industry=半導體業&from="+today+"&to="+today, 200)
	if list := stocks["stocks"].([]any); stocks["live"] != true || len(list) != 1 || list[0].(map[string]any)["symbol"] != "9001" || list[0].(map[string]any)["base"] != 110. {
		t.Fatal(stocks)
	}
	f.sql(t, `INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision) VALUES('9001',$1::date,121,121,121,121,1000000,121000000,11,'twse','test',1)`, today)
	sync()
	frame = get("/today", 200)["frame"].(map[string]any)
	if v := frame["values"].(map[string]any)["半導體業"].([]any); frame["live"] != false || v[0] != 121. || v[2] != nil {
		t.Fatal(frame)
	}

	// The stocks of two days beside the twenty before, the biggest change first.
	f.sql(t, `INSERT INTO watchlists(user_id,symbol) VALUES($1,'9002')`, f.uid)
	f.sql(t, `UPDATE prices SET volume=volume*3,amount=amount*3 WHERE symbol='9002' AND date BETWEEN $1::date AND $2::date`, day(3), day(2))
	stocks = get("/stocks?industry=半導體業&from="+day(3)+"&to="+day(2), 200)
	list := stocks["stocks"].([]any)
	if stocks["live"] != false || len(list) != 2 || list[0].(map[string]any)["symbol"] != "9002" || len(stocks["watched"].([]any)) != 1 {
		t.Fatal(stocks)
	}
	first := list[0].(map[string]any)
	near("amount", first["amount"], 270)
	near("base", first["base"], 90)
	near("move", first["move"], (0.9*0.9-1)*100)
	near("foreign", first["foreign"], 1.8)
	for _, bad := range []string{"industry=&from=" + today + "&to=" + today, "industry=x&from=" + today + "&to=" + day(1), "industry=x&from=" + day(40) + "&to=" + today, "industry=x&from=a&to=b"} {
		get("/stocks?"+bad, 400)
	}

	// Another classification computes every day again.
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockInfo','9002',$1::date,'c','{"industry_category":"光電業"}',2)`, day(1))
	if err := industryflow.SyncNow(ctx, f.app.S, today, time.Minute); err != nil {
		t.Fatal(err)
	}
	if out = get("", 200); len(out["industries"].([]any)) != 3 || f.count(t, `SELECT count(*) FROM industry_flow_marks WHERE computed_at<'2021-01-01'`) != 0 {
		t.Fatal(out["industries"])
	}
}
