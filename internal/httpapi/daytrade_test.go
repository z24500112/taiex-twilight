package httpapi

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"math"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/xuri/excelize/v2"
	"twstock/internal/screenexport"
)

// The 當沖 list: a three-session turnover above 4% admits a stock; the
// long and short rules split them, each ordered by that turnover, with the
// next business day's disposition and selling-first suspension marked.
func TestDaytradeList(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES
 ('L1','長多一','twse','stock','2020-01-01'),('L2','長多二','tpex','stock','2020-01-01'),('S1','長空一','twse','stock','2020-01-01'),
 ('M1','走平','twse','stock','2020-01-01'),('Q1','量少','twse','stock','2020-01-01'),('E1','基金','twse','etf','2020-01-01');
 INSERT INTO calendar(market,date,is_open,source) SELECT m,d,true,'test' FROM generate_series('2026-08-03'::date,'2026-11-06','1 day')d,
  unnest(ARRAY['all','twse','tpex']) m WHERE extract(isodow from d)<6;
 INSERT INTO market_calendar(date,is_open,source) VALUES('2026-11-07',false,'test'),('2026-11-08',false,'test'),('2026-11-09',true,'test');
 WITH days AS (SELECT date,(row_number() OVER (ORDER BY date))::float8 i FROM calendar WHERE market='all')
 INSERT INTO prices(symbol,date,open,high,low,close,volume,market,source,revision)
 SELECT s,date,c,c,c,c,v,m,'test',1 FROM days, LATERAL (VALUES
  ('L1',round((20*power(1.02,i))::numeric,2),60000,'twse'),
  ('L2',round((30*power(1.015,i))::numeric,2),80000,'tpex'),
  ('S1',round((100-0.01*i*i)::numeric,2),50000,'twse'),
  ('M1',50::numeric,70000,'twse'),
  ('Q1',round((20*power(1.02,i))::numeric,2),10000,'twse'),
  ('E1',round((20*power(1.02,i))::numeric,2),900000,'twse')) x(s,c,v,m);
 INSERT INTO shares(symbol,date,issued,source,revision) SELECT s,'2026-01-01',1000000,'test',1 FROM unnest(ARRAY['L1','L2','S1','M1','Q1','E1']) s;
 INSERT INTO exchange_dispositions(market,announced_on,symbol,name,condition,measure,period_start,period_end,repeat,day_trade,match_minutes,prepay,content) VALUES
 ('twse','2026-11-06','S1','長空一','連續3個營業日','第一次處置','2026-11-09','2026-11-20',false,false,5,'','test');
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
 ('TaiwanStockDayTradingSuspension','L1','2026-11-06','L1','{"stock_id":"L1","date":"2026-11-06","end_date":"2026-11-12","reason":"除息"}',1)`)
	code, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/daytrade", nil)
	if code != 200 {
		t.Fatal(code, out)
	}
	symbols := func(key string) []string {
		var v []string
		for _, r := range out[key].([]any) {
			v = append(v, r.(map[string]any)["symbol"].(string))
		}
		return v
	}
	long, short := symbols("long"), symbols("short")
	if out["date"] != "2026-11-06" || out["next"] != "2026-11-09" || out["eligible"] != 4. || len(out["unknown"].([]any)) != 0 {
		t.Fatal(out["date"], out["next"], out["eligible"], out["unknown"])
	}
	if len(long) != 2 || long[0] != "L2" || long[1] != "L1" || len(short) != 1 || short[0] != "S1" {
		t.Fatal("lists", long, short)
	}
	first := out["long"].([]any)[1].(map[string]any)
	if math.Abs(first["turnover3"].(float64)-.06) > 1e-9 || math.Abs(first["turnover"].(float64)-.06) > 1e-9 || first["volume_lots"] != 60. {
		t.Fatal("turnover", first)
	}
	if slope := first["ma20_slope"].(float64); math.Abs(slope-.02) > 1e-3 || first["macd_signal"].(float64) <= 0 || first["osc"].(float64) <= 0 {
		t.Fatal("indicators", first)
	}
	// 布林位階 is the close against the 20-day bands: middle 0, bands ±10.
	bollPosition := func(symbol string) float64 {
		var mid, dev, last float64
		if err := f.app.S.DB.QueryRow(context.Background(), `WITH w AS (SELECT close::float8 c,date FROM prices WHERE symbol=$1 ORDER BY date DESC LIMIT 20)
SELECT avg(c),stddev_pop(c),(SELECT c FROM w ORDER BY date DESC LIMIT 1) FROM w`, symbol).Scan(&mid, &dev, &last); err != nil {
			t.Fatal(err)
		}
		return (last - mid) / (2 * dev) * 10
	}
	if got, want := first["boll_position"].(float64), bollPosition("L1"); math.Abs(got-want) > 1e-9 || want <= 0 {
		t.Fatal("boll_position", got, want)
	}
	// 布林帶寬（下軌） is the bands' width over the lower band, the
	// international one over the middle band.
	var mid, dev float64
	if err := f.app.S.DB.QueryRow(context.Background(), `SELECT avg(c),stddev_pop(c) FROM (SELECT close::float8 c FROM prices WHERE symbol='L1' ORDER BY date DESC LIMIT 20) w`).Scan(&mid, &dev); err != nil {
		t.Fatal(err)
	}
	if got, want := first["bandwidth_lower"].(float64), 4*dev/(mid-2*dev); math.Abs(got-want) > 1e-9 || want <= 0 {
		t.Fatal("bandwidth_lower", got, want)
	}
	if got, want := first["bandwidth"].(float64), 4*dev/mid; math.Abs(got-want) > 1e-9 {
		t.Fatal("bandwidth", got, want)
	}
	if s := first["suspension"].(map[string]any); s["reason"] != "除息" || s["end"] != "2026-11-12" || first["disposition"] != nil {
		t.Fatal("suspension", first)
	}
	sell := out["short"].([]any)[0].(map[string]any)
	if d := sell["disposition"].(map[string]any); d["match_minutes"] != 5. || d["start"] != "2026-11-09" || sell["ma20_slope"].(float64) > .0003 || sell["osc"].(float64) >= 0 {
		t.Fatal("short", sell)
	}
	if got, want := sell["boll_position"].(float64), bollPosition("S1"); math.Abs(got-want) > 1e-9 || want >= 0 {
		t.Fatal("short boll_position", got, want)
	}
	// The export: the list shown, in the page's order, as JSON, CSV or Excel.
	export := func(query string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		f.app.daytradeExport(w, httptest.NewRequest("GET", "/api/v1/daytrade/export?"+query, nil))
		return w
	}
	var table struct {
		Columns []screenexport.Column `json:"columns"`
		Items   []map[string]any      `json:"items"`
	}
	w := export("side=long&format=json")
	if w.Code != 200 || w.Header().Get("Content-Disposition") != `attachment; filename="daytrade-2026-11-06-long.json"` {
		t.Fatal(w.Code, w.Header(), w.Body)
	}
	if err := json.Unmarshal(w.Body.Bytes(), &table); err != nil || len(table.Items) != 2 || table.Items[0]["symbol"] != "L2" || table.Items[1]["symbol"] != "L1" ||
		table.Items[1]["rank"] != 2. || table.Items[1]["side"] != "做多" || table.Items[1]["suspension"] != "除息，至 2026/11/12" || table.Items[1]["next"] != "2026-11-09" ||
		table.Items[1]["boll_position"] != first["boll_position"] || table.Items[1]["turnover3"] != first["turnover3"] || table.Columns[15].Label != "布林位階" ||
		table.Columns[16].Label != "布林帶寬（下軌）" || table.Items[1]["bandwidth_lower"] != first["bandwidth_lower"] || table.Items[1]["bandwidth"] != first["bandwidth"] {
		t.Fatal(err, table)
	}
	// Sorted by a column, each row keeps its rank in the list.
	w = export("side=long&sort=symbol&dir=asc&format=json")
	if err := json.Unmarshal(w.Body.Bytes(), &table); err != nil || table.Items[0]["symbol"] != "L1" || table.Items[0]["rank"] != 2. || table.Items[1]["rank"] != 1. {
		t.Fatal(err, table)
	}
	w = export("side=short&format=csv&date=2026-11-06")
	records, err := csv.NewReader(bytes.NewReader(bytes.TrimPrefix(w.Body.Bytes(), []byte{0xEF, 0xBB, 0xBF}))).ReadAll()
	if err != nil || len(records) != 2 || records[0][15] != "布林位階" || records[1][0] != "做空" || records[1][2] != "S1" || records[1][4] != "上市" ||
		records[1][10] != "5%" || records[0][16] != "布林帶寬（下軌）" || !strings.HasSuffix(records[1][16], "%") || records[1][18] != "處置中 2026/11/09～2026/11/20，每 5 分鐘撮合" {
		t.Fatal(err, records)
	}
	w = export("side=long&format=xlsx&sort=bandwidth_lower&dir=desc")
	book, err := excelize.OpenReader(bytes.NewReader(w.Body.Bytes()))
	if err != nil {
		t.Fatal(err, w.Code, w.Body.String())
	}
	sheet, err := book.GetRows("當沖名單")
	if err != nil || len(sheet) != 3 || sheet[0][0] != "方向" || sheet[0][15] != "布林位階" {
		t.Fatal(err, sheet)
	}
	// Both lists in one workbook, a sheet each, in the page's order (user,
	// 2026-12-21); CSV and JSON stay one list.
	w = export("side=both&format=xlsx&sort=symbol&dir=desc")
	if w.Code != 200 || w.Header().Get("Content-Disposition") != `attachment; filename="daytrade-2026-11-06.xlsx"` {
		t.Fatal(w.Code, w.Header(), w.Body)
	}
	if book, err = excelize.OpenReader(bytes.NewReader(w.Body.Bytes())); err != nil {
		t.Fatal(err)
	}
	if names := book.GetSheetList(); len(names) != 2 || names[0] != "做多" || names[1] != "做空" {
		t.Fatal(names)
	}
	longSheet, err := book.GetRows("做多")
	if err != nil || len(longSheet) != 3 || longSheet[0][0] != "方向" || longSheet[1][0] != "做多" || longSheet[1][2] != "L2" || longSheet[1][1] != "1" || longSheet[2][2] != "L1" {
		t.Fatal(err, longSheet)
	}
	shortSheet, err := book.GetRows("做空")
	if err != nil || len(shortSheet) != 2 || shortSheet[1][0] != "做空" || shortSheet[1][2] != "S1" || shortSheet[0][15] != "布林位階" {
		t.Fatal(err, shortSheet)
	}
	for query, code := range map[string]int{"side=long&format=pdf": 400, "side=both&format=csv": 400, "side=both&format=json": 400, "side=long&sort=name&format=csv": 400,
		"side=long&sort=osc&dir=up&format=csv": 400, "side=long&format=csv&date=2026-11-07": 404} {
		if w = export(query); w.Code != code {
			t.Fatal(query, w.Code, w.Body)
		}
	}
	// The list is kept while what it reads stays: another revision of the
	// site (the minute backfill's) reuses it, the day's prices rebuild it.
	built := out["generated_at"]
	f.sql(t, `SELECT nextval('data_revision_seq')`)
	if _, again := otpHTTP(t, f.client, f.srv.URL, "GET", "/daytrade", nil); again["generated_at"] != built {
		t.Fatal("rebuilt on an unrelated revision", again["generated_at"], built)
	}
	f.sql(t, `UPDATE prices SET revision=revision+100 WHERE symbol='L1' AND date='2026-11-06'`)
	if _, again := otpHTTP(t, f.client, f.srv.URL, "GET", "/daytrade", nil); again["generated_at"] == built {
		t.Fatal("kept after the day's prices changed")
	}
	// A list that is half an hour old is shown at once and built anew behind it, once.
	f.app.daytradeLists.mu.Lock()
	old := time.Now().Add(-time.Hour)
	for key, list := range f.app.daytradeLists.lists {
		list.GeneratedAt = old
		f.app.daytradeLists.lists[key] = list
	}
	f.app.daytradeLists.mu.Unlock()
	for range 2 {
		list, _, _, err := f.app.daytradeList(context.Background(), "")
		if err != nil || len(list.Long) != 2 {
			t.Fatal(err, list)
		}
		if f.app.daytradeLists.count() > 1 {
			t.Fatal("built more than once at a time")
		}
	}
	for i := 0; ; i++ {
		list, _, _, err := f.app.daytradeList(context.Background(), "")
		if err != nil || i > 200 {
			t.Fatal("the old list stays", err)
		}
		if list.GeneratedAt.After(old.Add(30 * time.Minute)) {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	// A holiday has no list.
	if code, out = otpHTTP(t, f.client, f.srv.URL, "GET", "/daytrade?date=2026-11-07", nil); code != 404 {
		t.Fatal(code, out)
	}
	if code, out = otpHTTP(t, f.client, f.srv.URL, "GET", "/daytrade?date=bad", nil); code != 400 {
		t.Fatal(code, out)
	}
}

func TestDaytradeRulesAtTheirEdges(t *testing.T) {
	v := func(x float64) *float64 { return &x }
	item := daytradeItem{Turnover3: .0401, MA20Slope: v(.01), MACDSignal: v(.1), OSC: v(.1)}
	if !daytradeLong(item) || daytradeShort(item) {
		t.Fatal("long at 1%")
	}
	item.Turnover3 = .04
	if daytradeLong(item) {
		t.Fatal("turnover must exceed 4%")
	}
	item = daytradeItem{Turnover3: .05, MA20Slope: v(.0003), MACDSignal: v(-.1), OSC: v(-.1)}
	if !daytradeShort(item) || daytradeLong(item) {
		t.Fatal("short at 0.03%")
	}
	item.MA20Slope = v(.00031)
	if daytradeShort(item) {
		t.Fatal("short above 0.03%")
	}
	item = daytradeItem{Turnover3: .05, MA20Slope: v(.02), MACDSignal: v(0), OSC: v(.1)}
	if daytradeLong(item) {
		t.Fatal("signal line at 0")
	}
}

// The 籌碼 tab: whole lots a day per branch, the window ranked, average
// prices from the price levels, brokers summed for the lists only, and the
// app's share count rounded to 100 lots.
func TestBrokerChips(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('T1','測試','twse','stock','2020-01-01');
 INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,true,'test' FROM generate_series('2026-10-01'::date,'2026-11-06','1 day')d WHERE extract(isodow from d)<6;
 INSERT INTO prices(symbol,date,open,high,low,close,volume,market,source,revision) SELECT 'T1',date,100,100,100,100,10500,'twse','test',1 FROM calendar;
 INSERT INTO shares(symbol,date,issued,source,revision) VALUES('T1','2026-01-01',1234567,'test',1);
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
 ('TaiwanStockHoldingSharesPer','T1','2026-10-23','total','{"HoldingSharesLevel":"total","unit":1240000}',1),
 ('TaiwanSecuritiesTraderInfo','','2000-01-01','A1','{"securities_trader_id":"A1","securities_trader":"甲-台北"}',1),
 ('TaiwanSecuritiesTraderInfo','','2000-01-01','A2','{"securities_trader_id":"A2","securities_trader":"甲-台中"}',1),
 ('TaiwanSecuritiesTraderInfo','','2000-01-01','B0','{"securities_trader_id":"B0","securities_trader":"乙"}',1);
 INSERT INTO broker_branch_days(symbol,date,row_count,revision) SELECT 'T1',date,3,1 FROM calendar WHERE date>='2026-11-02';
 INSERT INTO broker_branch_daily(symbol,date,branch_id,name,buy,sell,revision) VALUES
 ('T1','2026-11-05','A1','甲台北',30000,0,1),('T1','2026-11-05','B0','乙',0,1000,1),
 ('T1','2026-11-06','A1','甲台北',2500,0,1),('T1','2026-11-06','A2','甲台中',1800,0,1),('T1','2026-11-06','B0','乙',0,3900,1);
 INSERT INTO raw_data(source,dataset,symbol,date,payload,revision) VALUES
 ('finmind','TaiwanStockTradingDailyReport','T1','2026-11-05','[{"securities_trader_id":"A1","securities_trader":"甲台北","price":90,"buy":30000,"sell":0},{"securities_trader_id":"B0","securities_trader":"乙","price":91,"buy":0,"sell":1000}]',1),
 ('finmind','TaiwanStockTradingDailyReport','T1','2026-11-06','[{"securities_trader_id":"A1","securities_trader":"甲台北","price":100,"buy":1000,"sell":0},{"securities_trader_id":"A1","securities_trader":"甲台北","price":102,"buy":1500,"sell":0},{"securities_trader_id":"A2","securities_trader":"甲台中","price":101,"buy":1800,"sell":0},{"securities_trader_id":"B0","securities_trader":"乙","price":99,"buy":0,"sell":3900}]',1)`)
	get := func(query string) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/indicators/T1/broker-chips?end=2026-11-06&"+query, nil)
		if code != 200 {
			t.Fatal(code, out)
		}
		return out
	}
	rows := func(out map[string]any, side string) [][3]any {
		var v [][3]any
		for _, r := range out[side].([]any) {
			m := r.(map[string]any)
			price := any(nil)
			if p, ok := m["avg_price"].(float64); ok {
				price = math.Round(p*10000) / 10000
			}
			v = append(v, [3]any{m["name"], m["lots"], price})
		}
		return v
	}
	day := get("period=1")
	if day["status"] != "complete" || day["net_lots"] != 0. || day["volume_lots"] != 10. || day["direction"] != "中立" || day["app_issued"] != 1200000. || day["issued"] != 1234567. {
		t.Fatal(day)
	}
	if b, s := rows(day, "buyers"), rows(day, "sellers"); len(b) != 2 || b[0] != [3]any{"甲-台北", 2., 101.2} || b[1] != [3]any{"甲-台中", 1., 101.} || len(s) != 1 || s[0] != [3]any{"乙", -3., 99.} {
		t.Fatal("branches", b, s)
	}
	firm := get("period=1&group=firm")
	// The brokers' lists: 甲's 4,300 shares floor to 4 lots, one more than
	// its branches' floors; the summary stays the branches'.
	if b, s := rows(firm, "buyers"), rows(firm, "sellers"); len(b) != 1 || b[0] != [3]any{"甲", 4., 101.1163} || len(s) != 1 || s[0] != [3]any{"乙", -3., 99.} || firm["net_lots"] != 0. || firm["direction"] != "中立" {
		t.Fatal("brokers", b, s, firm)
	}
	week := get("period=5")
	if week["from"] != "2026-11-02" || week["net_lots"] != 29. || week["volume_lots"] != 50. || week["direction"] != "大買" {
		t.Fatal(week)
	}
	if b := rows(week, "buyers"); b[0] != [3]any{"甲-台北", 32., 90.8615} {
		t.Fatal("window average", b)
	}
	if code, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/indicators/T1/broker-chips?end=2026-11-06&period=3", nil); code != 400 {
		t.Fatal(code, out)
	}
	if code, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/indicators/T1/broker-chips?end=2026-11-06&period=1&group=x", nil); code != 400 {
		t.Fatal(code, out)
	}
	if code, missing := otpHTTP(t, f.client, f.srv.URL, "GET", "/indicators/T1/broker-chips?end=2026-11-09&period=1", nil); code != 200 || missing["status"] != "missing_data" {
		t.Fatal(code, missing)
	}
}

func TestBrokerChipsDirectionAndFirm(t *testing.T) {
	v := func(x float64) *float64 { return &x }
	for _, c := range []struct {
		in   *float64
		want string
	}{{nil, ""}, {v(.05), "大買"}, {v(.0499), "中立"}, {v(-.05), "大賣"}, {v(-.0499), "中立"}} {
		if got := brokerChipsDirectionLabel(c.in); got != c.want {
			t.Fatal(c.in, got)
		}
	}
	for in, want := range map[string]string{"凱基-台北": "凱基", "美商高盛": "美商高盛", "華南永昌-麻豆": "華南永昌"} {
		if got := brokerFirm(in); got != want {
			t.Fatal(in, got)
		}
	}
}

// The export sorts as the page does: a missing value last either way,
// equal values in the list's order.
func TestDaytradeOrder(t *testing.T) {
	v := func(x float64) *float64 { return &x }
	items := []daytradeItem{{Symbol: "B", BollPosition: v(3)}, {Symbol: "A"}, {Symbol: "C", BollPosition: v(12)}, {Symbol: "D", BollPosition: v(3)}}
	for key, want := range map[string][]int{
		"boll_position desc": {2, 0, 3, 1},
		"boll_position asc":  {0, 3, 2, 1},
		"symbol asc":         {1, 0, 2, 3},
		"rank desc":          {3, 2, 1, 0},
	} {
		parts := strings.Fields(key)
		if got := daytradeOrder(items, parts[0], parts[1]); fmt.Sprint(got) != fmt.Sprint(want) {
			t.Error(key, got)
		}
	}
}
