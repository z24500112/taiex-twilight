package research

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"twstock/internal/realtime"
	"twstock/internal/store"
)

func iptr(v int64) *int64 { return &v }

// A past day: a time reads the minutes before it; 13:30 and 「最新」 read the
// close; a quiet minute is no trade.
func TestIntradayPointCutoffs(t *testing.T) {
	day := intradayDay{bars: []intradayBar{
		{minute: 9 * 60, high: 10, low: 9, close: 9.5, volume: 1000},
		{minute: 9*60 + 1, high: 11, low: 9.5, close: 10.5, volume: 2000},
		{minute: 13*60 + 30, high: 10, low: 10, close: 10, volume: 5000},
	}}
	p, reason := day.point("09:01")
	if reason != "" || p.price != 9.5 || p.high != 10 || p.low != 9 || p.volume != 1000 {
		t.Fatal("09:01", p, reason)
	}
	p, reason = day.point("09:05")
	if reason != "" || p.price != 10.5 || p.high != 11 || p.volume != 3000 || !near(p.average, (9.5*1000+10.5*2000)/3000) {
		t.Fatal("09:05", p, reason)
	}
	if q, _ := day.point("13:25"); q != p {
		t.Fatal("13:25 is before the closing auction", q)
	}
	for _, at := range []string{"13:30", IntradayLatest} {
		if p, reason = day.point(at); reason != "" || p.price != 10 || p.volume != 8000 || p.low != 9 {
			t.Fatal(at, p, reason)
		}
	}
	late := intradayDay{bars: day.bars[1:]}
	if _, reason = late.point("09:01"); reason != "到 09:01 前沒有成交" {
		t.Fatal("no trade before", reason)
	}
	if _, reason = (intradayDay{reason: "分鐘資料有未確認的缺段"}).point("10:00"); reason != "分鐘資料有未確認的缺段" {
		t.Fatal("incomplete day", reason)
	}
}

// Today: 「最新」 is the quote; a time reads the samples before it, with the
// exchange's cumulative volume and average; a time not reached is unknown.
func TestIntradayLiveDay(t *testing.T) {
	day := intradayDay{live: true, now: 10*60 + 12, quote: &realtime.Quote{Close: ptr(12.), High: ptr(12.5), Low: ptr(9.), TotalVolume: iptr(90000), Average: ptr(11.)},
		bars: []intradayBar{
			{minute: 9 * 60, high: 10, low: 9, close: 9.8, total: ptr(40000.), average: ptr(9.6)},
			{minute: 9*60 + 59, high: 11.5, low: 11, close: 11.2, total: ptr(70000.), average: ptr(10.1)},
			{minute: 10 * 60, high: 11.6, low: 11.4, close: 11.6, total: ptr(75000.), average: ptr(10.3)},
		}}
	p, reason := day.point(IntradayLatest)
	if reason != "" || p.price != 12 || p.high != 12.5 || p.volume != 90000 || p.average != 11 {
		t.Fatal("latest", p, reason)
	}
	p, reason = day.point("10:00")
	if reason != "" || p.price != 11.2 || p.high != 11.5 || p.low != 9 || p.volume != 70000 || p.average != 10.1 {
		t.Fatal("10:00", p, reason)
	}
	if _, reason = day.point("10:13"); reason != "尚未到 10:13" {
		t.Fatal("not reached", reason)
	}
	// After the close, the regular session's volume is the 13:30 sample's,
	// without the 14:30 fixed-price trades the quote adds.
	closed := day
	closed.now = intradayClose
	closed.bars = append(slices.Clone(day.bars), intradayBar{minute: intradayClose, high: 12, low: 12, close: 12, total: ptr(88000.)})
	if p, reason = closed.point(IntradayLatest); reason != "" || p.volume != 88000 || p.price != 12 {
		t.Fatal("after the close", p, reason)
	}
	if _, reason = (intradayDay{live: true, now: 9 * 60}).point(IntradayLatest); reason != "今天尚無成交" {
		t.Fatal("no quote", reason)
	}
	// Minutes sampled before the first trade carry the previous close with a
	// cumulative volume of 0: they are not trades.
	late := intradayDay{live: true, now: 10*60 + 12, bars: []intradayBar{
		{minute: 9 * 60, high: 13, low: 13, close: 13, total: ptr(0.)},
		{minute: 9*60 + 30, high: 12, low: 11.8, close: 11.9, volume: 2000, total: ptr(2000.)},
	}}
	if p, reason = late.point("10:00"); reason != "" || p.high != 12 || p.low != 11.8 || p.price != 11.9 || p.volume != 2000 {
		t.Fatal("before the first trade", p, reason)
	}
	if _, reason = late.point("09:30"); reason != "到 09:30 前沒有成交" {
		t.Fatal("no trade before 09:30", reason)
	}
}

func TestIntradayValuesChangeAndRatio(t *testing.T) {
	bars := func(volume float64) intradayDay {
		return intradayDay{bars: []intradayBar{{minute: 9 * 60, high: 10, low: 10, close: 10, volume: volume}, {minute: 11 * 60, high: 10, low: 10, close: 10, volume: 7000}}}
	}
	day := bars(3000)
	day.reference = 8
	previous := []intradayDay{bars(1000), bars(1000), bars(2000), bars(1000), bars(1000), {reason: "該日沒有官方分鐘 K"}}
	operands := []Operand{{Field: "intraday_change", At: "10:00"}, {Field: "intraday_volume_ratio", At: "10:00"}, {Field: "intraday_volume_lots", At: IntradayLatest}, {Field: "intraday_vwap", At: "10:00"}}
	values, info := intradayValues(day, previous, operands)
	if !near(values["intraday_change@10:00"].(float64), .25) || !near(values["intraday_volume_ratio@10:00"].(float64), 2.5) ||
		values["intraday_volume_lots@latest"] != 10. || values["intraday_vwap@10:00"] != 10. || len(info) != 0 {
		t.Fatal(values, info)
	}
	day.reference = 0
	values, info = intradayValues(day, previous[2:], operands)
	if values["intraday_change@10:00"] != nil || info["intraday_change@10:00"].Reason != "缺當日平盤參考價" ||
		info["intraday_volume_ratio@10:00"].Reason != "前 5 個交易日同時段資料不完整" {
		t.Fatal("unknown", values, info)
	}
}

func intradayScreen(c Condition) ScreenDefinition {
	return ScreenDefinition{HornLookback: 60, Markets: []string{"twse"}, Condition: c, Sort: Operand{Field: "close"}, Descending: true}
}

func TestIntradayValidation(t *testing.T) {
	price := func(o Operand) Condition { return Condition{Op: "gt", Left: o, Right: Operand{Field: "close"}} }
	if e := intradayScreen(price(Operand{Field: "intraday_price", At: "10:00"})).Validate(); e != nil {
		t.Fatal(e)
	}
	for name, c := range map[string]Condition{
		"no time":     price(Operand{Field: "intraday_price"}),
		"bad time":    price(Operand{Field: "intraday_price", At: "13:31"}),
		"open minute": price(Operand{Field: "intraday_price", At: "09:00"}),
		"lag":         price(Operand{Field: "intraday_price", At: "10:00", Lag: 1}),
		"window":      price(Operand{Field: "intraday_price", At: "10:00", Aggregate: "mean", Window: 5}),
		"cross":       {Op: "cross_up", Left: Operand{Field: "intraday_price", At: "10:00"}, Right: Operand{Field: "close"}},
		"count":       {Op: "count", Window: 3, Count: 2, Children: []Condition{price(Operand{Field: "intraday_price", At: "latest"})}},
		"daily time":  price(Operand{Field: "close", At: "10:00"}),
	} {
		if e := intradayScreen(c).Validate(); e == nil {
			t.Error(name, "accepted")
		}
	}
	// research-v19: a strategy takes them at a time, not 「最新」.
	d := DefaultDefinition()
	d.Entry = price(Operand{Field: "intraday_price", At: "10:00"})
	if e := d.Validate(); e != nil {
		t.Fatal("strategy refused 盤中價 at 10:00", e)
	}
	d.Entry = price(Operand{Field: "intraday_price", At: IntradayLatest})
	if e := d.Validate(); e == nil || !strings.Contains(e.Error(), "09:01～13:25") {
		t.Fatal("strategy accepted 盤中價 at 最新", e)
	}
}

// The date's 盤中價 is compared with the day before's fields; a live day
// without its daily bar shows the live price.
func TestScreenEvaluateIntradayReadsTheDayBefore(t *testing.T) {
	d := intradayScreen(Condition{Op: "gt", Left: Operand{Field: "intraday_price", At: "10:00"}, Right: Operand{Field: "close"}})
	daily := []Bar{
		{Date: "2026-12-11", Key: "2026-12-11", Close: 100, Values: map[string]any{"close": 100.}},
		{Date: "2026-12-14", Key: "2026-12-14", Close: 105, Values: map[string]any{"close": 105.}},
		{Date: "2026-12-15", Key: "2026-12-15", Close: 120, Values: map[string]any{"close": 120.}},
	}
	input := Input{Instrument: Instrument{Symbol: "2330", Market: "twse", Kind: "stock"}, Daily: daily,
		Intraday: map[string]map[string]any{"2026-12-15": {"intraday_price@10:00": 110.}}}
	r := ScreenEvaluate(d, input, "2026-12-15")
	if r["status"] != "matched" || r["daily_from"] != "2026-12-14" || r["close"] != 120. || r["sort_value"] != 105. {
		t.Fatal("past day", r["status"], r["daily_from"], r["close"], r["sort_value"])
	}
	input.Daily = daily[:2]
	input.Intraday = map[string]map[string]any{"2026-12-16": {"intraday_price@10:00": 104., "intraday_price@latest": 106.}}
	r = ScreenEvaluate(d, input, "2026-12-16")
	if r["status"] != "unmatched" || r["close"] != 106. || len(r["missing"].([]string)) != 0 {
		t.Fatal("live day", r["status"], r["close"], r["missing"])
	}
	input.Intraday = nil
	input.IntradayInfo = map[string]map[string]ChipFieldInfo{"2026-12-16": {"intraday_price@10:00": {Reason: "尚未到 10:00"}}}
	r = ScreenEvaluate(d, input, "2026-12-16")
	if r["status"] != "unknown" || !strings.Contains(fmt.Sprint(r["missing"]), "盤中價（10:00）：尚未到 10:00") {
		t.Fatal("not reached", r["status"], r["missing"])
	}
}

func intradayStore(t *testing.T) *store.Store {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	ctx := context.Background()
	admin, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	schema := fmt.Sprintf("twstock_intraday_test_%d", time.Now().UnixNano())
	quoted := pgx.Identifier{schema}.Sanitize()
	if _, err = admin.Exec(ctx, "CREATE SCHEMA "+quoted); err != nil {
		t.Fatal(err)
	}
	u, _ := url.Parse(dsn)
	q := u.Query()
	q.Set("search_path", schema)
	u.RawQuery = q.Encode()
	s, err := store.Open(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.DB.Close(); admin.Exec(ctx, "DROP SCHEMA "+quoted+" CASCADE"); admin.Close() })
	return s
}

// LoadIntraday reads official minutes with their evidence and reference
// price, and today's live quotes and samples.
func TestLoadIntradayOfficialAndLive(t *testing.T) {
	s := intradayStore(t)
	ctx := context.Background()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	days := []string{"2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-14", "2026-12-15"}
	for k, day := range days {
		// 1,000 shares at 09:00 each day, 3,000 on the 15th; 2,000 at 13:30.
		volume := 1000
		if day == "2026-12-15" {
			volume = 3000
		}
		exec(`INSERT INTO official_minutes(symbol,date,minute,session,open,high,low,close,volume,revision) VALUES
			('2330',$1::date,($1::text||' 09:00')::timestamp AT TIME ZONE 'Asia/Taipei','regular',10,11,9,10,$2,1),
			('2330',$1::date,($1::text||' 13:30')::timestamp AT TIME ZONE 'Asia/Taipei','regular',12,12,12,12,2000,1),
			('2330',$1::date,($1::text||' 14:30')::timestamp AT TIME ZONE 'Asia/Taipei','afterhours',12,12,12,12,9000,1)`, day, volume)
		status := "verified"
		if k == 1 {
			status = "waiting_prices"
		}
		exec(`INSERT INTO minute_evidence_checks(symbol,date,status) VALUES('2330',$1,$2)`, day, status)
	}
	exec(`INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockPriceLimit','2330','2026-12-15','x','{"reference_price":8,"limit_up":8.8,"limit_down":7.2}',1)`)
	operands := []Operand{{Field: "intraday_price", At: IntradayLatest}, {Field: "intraday_change", At: "10:00"}, {Field: "intraday_volume_ratio", At: "10:00"}}
	values, info, err := LoadIntraday(ctx, s.DB, "2330", []string{"2026-12-08", "2026-12-15"}, days, operands, nil)
	if err != nil {
		t.Fatal(err)
	}
	if v := values["2026-12-15"]; v["intraday_price@latest"] != 12. || !near(v["intraday_change@10:00"].(float64), .25) {
		t.Fatal("15th", v, info["2026-12-15"])
	}
	// The 8th, uncertified, is one of the 15th's five days before.
	if info["2026-12-15"]["intraday_volume_ratio@10:00"].Reason == "" || info["2026-12-08"]["intraday_price@latest"].Reason != "分鐘資料有未確認的缺段" {
		t.Fatal("uncertified day", info)
	}
	exec(`UPDATE minute_evidence_checks SET status='not_needed' WHERE date='2026-12-08'`)
	values, _, err = LoadIntraday(ctx, s.DB, "2330", []string{"2026-12-15"}, days, operands, nil)
	if err != nil || !near(values["2026-12-15"]["intraday_volume_ratio@10:00"].(float64), 3) {
		t.Fatal("ratio", values, err)
	}
	// Today, live at 10:12:35.
	exec(`CREATE TABLE IF NOT EXISTS sampled_minutes_20261216 PARTITION OF sampled_minutes FOR VALUES FROM ('2026-12-16') TO ('2026-12-17')`)
	exec(`INSERT INTO sampled_minutes(date,symbol,minute,session,open,high,low,close,volume,average,last_total,first_at,last_at) VALUES
		('2026-12-16','2330','2026-12-16 09:59:00+08','regular',9,9.5,9,9.4,100,9.2,4000,now(),now()),
		('2026-12-16','2330','2026-12-16 10:12:00+08','regular',9.6,9.6,9.6,9.6,100,9.3,4500,now(),now())`)
	live := &IntradayLive{Date: "2026-12-16", Time: time.Date(2026, 12, 16, 10, 12, 35, 0, realtime.Taipei),
		Quotes: map[string]realtime.Quote{"2330": {Close: ptr(9.6), Change: ptr(1.6), High: ptr(9.8), Low: ptr(9.), TotalVolume: iptr(4600), Average: ptr(9.3)}}}
	operands = []Operand{{Field: "intraday_change", At: IntradayLatest}, {Field: "intraday_price", At: "10:00"}, {Field: "intraday_price", At: "10:30"}}
	values, info, err = LoadIntraday(ctx, s.DB, "2330", []string{"2026-12-16"}, append(days, "2026-12-16"), operands, live)
	if err != nil {
		t.Fatal(err)
	}
	if v := values["2026-12-16"]; !near(v["intraday_change@latest"].(float64), 9.6/8-1) || v["intraday_price@10:00"] != 9.4 ||
		info["2026-12-16"]["intraday_price@10:30"].Reason != "尚未到 10:30" {
		t.Fatal("live", v, info)
	}
}
