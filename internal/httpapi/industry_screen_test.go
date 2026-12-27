package httpapi

import (
	"context"
	"math"
	"os"
	"strings"
	"testing"
	"time"

	"twstock/internal/industryflow"
	"twstock/internal/research"
)

// 快速選股 by the money going into a stock's industry: the figures of the
// page's 近 5 天合計, their places, and the days they are not known.
func TestScreenByIndustryFlow(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	ctx := context.Background()
	const today = "2026-12-24"
	// Three industries of a stock each for thirty days: 100, 200 and 700
	// million a day; in the last five the first trades 300 and the last 500.
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,industry) VALUES('9001','甲','twse','stock','半導體業'),('9002','乙','tpex','stock','鋼鐵工業'),('9003','丙','twse','stock','航運業'),('9004','丁','twse','etf','')`)
	f.sql(t, `INSERT INTO shares(symbol,date,issued,source,revision) SELECT s,'2026-10-01',100000000,'test',1 FROM unnest(array['9001','9002','9003','9004']) s`)
	f.sql(t, `INSERT INTO calendar(market,date,is_open,source) SELECT 'all',$1::date-n,true,'test' FROM generate_series(0,29) n`, today)
	f.sql(t, `INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision)
		SELECT x.s,$1::date-n,100,100,100,100,v,v*100,0,x.m,'test',1 FROM generate_series(0,29) n,(VALUES('9001',1000000,3000000,'twse'),('9002',2000000,2000000,'tpex'),('9003',7000000,5000000,'twse'),('9004',1000000,1000000,'twse')) x(s,early,late,m) CROSS JOIN LATERAL (SELECT CASE WHEN n<5 THEN late ELSE early END v) y`, today)
	f.sql(t, `INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision)
		SELECT symbol,date,CASE symbol WHEN '9001' THEN 100000 WHEN '9002' THEN 500000 ELSE 0 END,CASE symbol WHEN '9003' THEN 300000 ELSE 0 END,100000,0,0,0,'test',1 FROM prices WHERE symbol<>'9004'`)
	f.sql(t, `INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) SELECT symbol,date,CASE symbol WHEN '9003' THEN 200000 ELSE 0 END,100000,15,'test',1 FROM prices WHERE symbol<>'9004' AND date<$1::date`, today)
	sync := func() {
		t.Helper()
		if err := industryflow.SyncNow(ctx, f.app.S, today, time.Minute); err != nil {
			t.Fatal(err)
		}
	}
	sync()
	screen := func(symbol, kind, day string) research.Bar {
		t.Helper()
		d := research.DefaultScreen()
		d.Condition = research.Condition{Op: "lte", Left: research.Operand{Field: "industry_share5_rank"}, Right: research.Operand{Value: 5.}}
		d.Sort = research.Operand{Field: "industry_inst5"}
		input, err := research.LoadScreen(ctx, f.app.S, d.Research(), research.Instrument{Symbol: symbol, Kind: kind, Market: "twse"}, day)
		if err != nil {
			t.Fatal(err)
		}
		if len(input.Daily) == 0 {
			t.Fatal("no days")
		}
		return input.Daily[len(input.Daily)-1]
	}
	want := func(b research.Bar, id string, v float64) {
		t.Helper()
		if got, ok := b.Values[id].(float64); !ok || math.Abs(got-v) > 1e-9 {
			t.Fatalf("%s: %v (%v), want %v", id, b.Values[id], b.FieldInfo[id], v)
		}
	}
	// 30 % of the turnover after 10 %, 20 % as before, 50 % after 70 %.
	for symbol, v := range map[string][]float64{"9001": {20, 1, 1, 2}, "9002": {0, 2, 3, 1}, "9003": {-20, 3, -1, 3}} {
		b := screen(symbol, "stock", today)
		want(b, "industry_share5", v[0])
		want(b, "industry_share5_rank", v[1])
		want(b, "industry_inst5", v[2])
		want(b, "industry_inst5_rank", v[3])
		if b.FieldInfo["industry_inst5"].Note != map[string]string{"9001": "半導體業", "9002": "鋼鐵工業", "9003": "航運業"}[symbol] {
			t.Fatal(b.FieldInfo["industry_inst5"])
		}
		// The brokers of the last day are not in.
		if b.Values["industry_broker5"] != nil || b.FieldInfo["industry_broker5_rank"].Status != "missing_data" || !strings.Contains(b.FieldInfo["industry_broker5"].Reason, "還沒公布") {
			t.Fatal(b.Values["industry_broker5"], b.FieldInfo["industry_broker5"])
		}
	}
	b := screen("9003", "stock", "2026-12-23")
	want(b, "industry_broker5", 0.5)
	want(b, "industry_broker5_rank", 1)
	if b = screen("9004", "etf", today); b.Values["industry_share5"] != nil || b.FieldInfo["industry_share5"].Status != "not_applicable" {
		t.Fatal(b.FieldInfo["industry_share5"])
	}
	// Fourteen days come before the first with figures.
	if b = screen("9001", "stock", "2026-12-08"); b.Values["industry_share5"] != nil || b.FieldInfo["industry_share5"].Status != "missing_data" {
		t.Fatal(b.Values["industry_share5"], b.FieldInfo["industry_share5"])
	}
	if b = screen("9001", "stock", "2026-12-09"); b.Values["industry_share5"] == nil {
		t.Fatal(b.FieldInfo["industry_share5"])
	}
	// The brokers arrive: not settled until the day is added up again, and
	// then nothing read before is used.
	settled := func(want bool) {
		t.Helper()
		if ok, err := industryflow.Settled(ctx, f.app.S, today); err != nil || ok != want {
			t.Fatal(ok, err)
		}
	}
	settled(true)
	f.sql(t, `INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) SELECT symbol,$1::date,700000,100000,15,'test',2 FROM instruments WHERE symbol IN ('9001','9002','9003')`, today)
	settled(false)
	sync()
	settled(true)
	want(screen("9001", "stock", today), "industry_broker5", 0.2)
	d := research.DefaultDefinition()
	d.Entry = research.Condition{Op: "gte", Left: research.Operand{Field: "industry_share5"}, Right: research.Operand{Value: 0.}}
	if err := d.Validate(); err == nil || !strings.Contains(err.Error(), "產業分類") {
		t.Fatal(err)
	}
}
