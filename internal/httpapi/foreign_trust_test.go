package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"twstock/internal/foreigntrust"
	"twstock/internal/research"
)

// 外投本比 is one set of rows: a screening's 前 N 名 condition, a strategy's
// preview and the market list's columns show the same share and place.
func TestForeignTrustRanksInScreeningAndMarketList(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES
 ('1101','台泥','twse','stock'),('2330','台積電','twse','stock'),('2317','鴻海','twse','stock'),('6488','環球晶','tpex','stock'),
 ('0050','元大台灣50','twse','etf'),('7777','興櫃股','emerging','stock')`)
	f.sql(t, `INSERT INTO shares(symbol,date,issued,source,revision) SELECT s,'2026-01-01',100000000,'test',1 FROM unnest(ARRAY['1101','2330','2317','6488','0050','7777']) s`)
	f.sql(t, `INSERT INTO calendar(market,date,is_open,source) SELECT m,d::date,true,'test'
 FROM unnest(ARRAY['twse','tpex']) m,generate_series('2026-11-30'::date,'2026-12-04'::date,interval '1 day') d`)
	f.sql(t, `INSERT INTO prices(symbol,date,open,high,low,close,change,volume,amount,market,source,revision)
 SELECT i.symbol,d::date,10,10,10,10,0,1000000,10000000,i.market,'test',1 FROM instruments i,generate_series('2026-11-30'::date,'2026-12-04'::date,interval '1 day') d
 WHERE i.symbol IN ('1101','2330','2317','6488','0050','7777')`)
	// A day: 台泥 2,000 lots (2%), 環球晶 1,000 lots (1%), 台積電 sells 500 lots; nobody trades 鴻海.
	f.sql(t, `INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision)
 SELECT v.symbol,d::date,v.fb,v.fs,v.tb,0,0,0,'test',1 FROM (VALUES('1101',1500000,0,500000),('6488',1000000,0,0),('2330',0,500000,0),('0050',90000000,0,0)) v(symbol,fb,fs,tb),
 generate_series('2026-11-30'::date,'2026-12-04'::date,interval '1 day') d`)
	if err := foreigntrust.Refresh(ctx, f.app.S, "2026-11-30", "2026-12-04"); err != nil {
		t.Fatal(err)
	}

	rank1, capital1 := research.ForeignTrustID(1, true), research.ForeignTrustID(1, false)
	d := research.DefaultScreen()
	d.Condition = research.Condition{Op: "and", Children: []research.Condition{
		{Op: "lte", Left: research.Operand{Field: rank1}, Right: research.Operand{Value: 2.}},
		{Op: "gt", Left: research.Operand{Field: research.ForeignTrustID(5, false)}, Right: research.Operand{Value: 0.04}},
	}}
	d.Sort = research.Operand{Field: capital1}
	if err := d.Validate(); err != nil {
		t.Fatal(err)
	}
	screen := func(symbol, market, kind string) map[string]any {
		t.Helper()
		input, err := research.LoadScreen(ctx, f.app.S, d.Research(), research.Instrument{Symbol: symbol, Market: market, Kind: kind}, "2026-12-04")
		if err != nil {
			t.Fatal(err)
		}
		return research.ScreenEvaluate(d, input, "2026-12-04")
	}
	// 台泥: first with 2% and 10% over five days; 環球晶: second with 1% and 5%.
	for _, want := range []struct {
		symbol, market, status string
		rank, ratio            any
	}{{"1101", "twse", "matched", 1., 0.02}, {"6488", "tpex", "matched", 2., 0.01}, {"2317", "twse", "unmatched", 3., 0.}, {"2330", "twse", "unmatched", 4., -0.005}} {
		got := screen(want.symbol, want.market, "stock")
		values := got["values"].(map[string]any)
		if got["status"] != want.status || values[rank1] != want.rank || values[capital1] != want.ratio || got["sort_value"] != want.ratio {
			t.Fatalf("%s: %v rank %v ratio %v sort %v %v", want.symbol, got["status"], values[rank1], values[capital1], got["sort_value"], got["missing"])
		}
	}
	// A period longer than the days computed, an ETF and an emerging stock are unknown with the reason.
	if v := screen("1101", "twse", "stock")["values"].(map[string]any); v[research.ForeignTrustID(5, false)] != 0.1 || v[research.ForeignTrustID(10, true)] != nil {
		t.Fatalf("periods %v %v", v[research.ForeignTrustID(5, false)], v[research.ForeignTrustID(10, true)])
	}
	for symbol, reason := range map[string]string{"0050": "ETF 不適用", "7777": "尚無完整的法人買賣資料"} {
		kind, market := "stock", "emerging"
		if symbol == "0050" {
			kind, market = "etf", "twse"
		}
		got := screen(symbol, market, kind)
		if got["status"] != "unknown" || !strings.Contains(strings.Join(got["missing"].([]string), "；"), reason) {
			t.Fatalf("%s: %v %v", symbol, got["status"], got["missing"])
		}
	}
	// A strategy may use the fields, on stocks only.
	strategy := research.DefaultDefinition()
	strategy.Entry = research.Condition{Op: "lte", Left: research.Operand{Field: rank1}, Right: research.Operand{Value: 15.}}
	if err := strategy.Validate(); err != nil {
		t.Fatal(err)
	}
	strategy.IncludeETF = true
	if err := strategy.Validate(); err == nil || !strings.Contains(err.Error(), "不適用 ETF") {
		t.Fatalf("ETF pool accepted: %v", err)
	}

	get := func(path string, handler func(w http.ResponseWriter, r *http.Request)) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", path, nil)
		r = r.WithContext(context.WithValue(r.Context(), identityKey, identity{ID: f.uid, Role: "member", Status: "active"}))
		w := httptest.NewRecorder()
		handler(w, r)
		return w
	}
	list := func(query string) []map[string]any {
		t.Helper()
		w := get("/api/v1/instruments?date=2026-12-04&rule_id=1&listing=&market=twse&"+query, f.app.instruments)
		if w.Code != 200 {
			t.Fatalf("%s: %d %s", query, w.Code, w.Body)
		}
		var body struct {
			Items []map[string]any `json:"items"`
		}
		json.Unmarshal(w.Body.Bytes(), &body)
		return body.Items
	}
	order := func(items []map[string]any) string {
		symbols := []string{}
		for _, item := range items {
			symbols = append(symbols, item["symbol"].(string))
		}
		return strings.Join(symbols, ",")
	}
	// The stocks of the exchange by their share, the ETF without one last.
	items := list("sort=ft1")
	if got := order(items); got != "1101,2317,2330,0050" {
		t.Fatalf("ft1 descending %s", got)
	}
	if items[0]["ft_ratio1"] != 0.02 || items[0]["ft_rank1"] != 1. || items[0]["ft_lots1"] != 2000. || items[0]["ft_ratio5"] != 0.1 || items[0]["ft_rank20"] != nil || items[3]["ft_ratio1"] != nil {
		t.Fatalf("columns %v", items[0])
	}
	if got := order(list("sort=ft5&sort_dir=asc")); got != "2330,2317,1101,0050" {
		t.Fatalf("ft5 ascending %s", got)
	}
	w := get("/api/v1/instruments/export?date=2026-12-04&rule_id=1&listing=&market=twse&sort=ft1&format=json", f.app.marketListExport)
	var table struct {
		Columns []struct{ Key, Label string } `json:"columns"`
		Items   []map[string]any              `json:"items"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &table); err != nil || len(table.Items) != 4 || table.Items[0]["ft1"] != 2.0 || table.Items[0]["ft_rank1"] != 1. || table.Items[2]["ft5"] != -2.5 {
		t.Fatalf("export %v %v", err, table.Items)
	}
	labels := ""
	for _, c := range table.Columns {
		labels += c.Label + "|"
	}
	for _, label := range []string{"外投 1 日／股本（%）", "外投 1 日排名", "外投 20 日／股本（%）", "外投 20 日排名"} {
		if !strings.Contains(labels, label) {
			t.Fatalf("export columns %s lack %s", labels, label)
		}
	}
}
