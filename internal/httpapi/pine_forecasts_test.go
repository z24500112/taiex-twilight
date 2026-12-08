package httpapi

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"
)

func TestPineTSMCDividendMatchesPublicFactFields(t *testing.T) {
	f := recoverySetup(t)
	var v struct {
		Symbol, AsOf string
		Issuer       struct {
			Release, Currency, AvailableBy, PublishedOn, ExDate, PayDate string
			Amount                                                       float64
		}
		TradingView struct {
			Currency, BuyBeforeMonthDay string
			NextAmount                  float64
		}
	}
	raw, err := os.ReadFile("../../testdata/pine-tv-tsmc-dividend-20261123.json")
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	parse := func(date string) int64 {
		stamp, e := time.Parse(time.RFC3339, date)
		if e != nil {
			t.Fatal(e)
		}
		return stamp.UnixMilli()
	}
	notice := map[string]any{"symbol": v.Symbol, "kind": "dividends", "event_id": "2Q26", "source": v.Issuer.Release, "currency": v.Issuer.Currency,
		"available_at": parse(v.Issuer.AvailableBy), "fields": map[string]any{"amount": v.Issuer.Amount, "ex_date": parse(v.Issuer.ExDate + "T00:00:00+08:00"), "pay_date": parse(v.Issuer.PayDate + "T00:00:00+08:00")}}
	if status, res := otpHTTP(t, f.client, f.srv.URL, "POST", "/admin/pine-forecasts", notice); status != 200 {
		t.Fatal(status, res)
	}
	status, res := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/"+v.Symbol+"?function=forecast&field=dividends&end="+v.AsOf, nil)
	if status != 200 {
		t.Fatal(status, res)
	}
	values := res["forecast"].(map[string]any)
	// The delayed ticker TradingView charts TSMC on reads the same dividend.
	if exchange, code, ok := strings.Cut(v.Symbol, ":"); ok && exchange == "TWSE" {
		if status, delayed := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/TWSE_DLY:"+code+"?function=forecast&field=dividends&end="+v.AsOf, nil); status != 200 ||
			fmt.Sprint(delayed["forecast"]) != fmt.Sprint(values) {
			t.Fatal("TWSE_DLY:"+code, status, delayed)
		}
	}
	ex := time.UnixMilli(int64(values["ex_date"].(float64))).In(time.FixedZone("Taipei", 8*3600))
	if values["amount"] != v.TradingView.NextAmount || res["unit"] != v.TradingView.Currency || ex.Format("01-02") != v.TradingView.BuyBeforeMonthDay {
		t.Fatal(res)
	}
}

func TestPineForecastsSelectOnlyKnownUpcomingRevisions(t *testing.T) {
	f := recoverySetup(t)
	// FinMind dates the record by its record date, after the ex-date.
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES ('2330','測試','twse','stock');
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision,fetched_at) VALUES
		('TaiwanStockDividend','2330','2020-06-23','cash','{"AnnouncementDate":"2020-06-01","CashExDividendTradingDate":"2020-06-17","CashDividendPaymentDate":"2020-07-01","CashEarningsDistribution":2.25,"CashStatutorySurplus":0.25}',1,'2021-01-01');
		INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision) VALUES
		('TaiwanStockDividend','2330','2020-06-23','cash','2020-06-01T10:00:00+08','2020-06-03T09:00:00+08','https://mops.twse.com.tw','{}',1)`)
	known := func(kind, date string) map[string]any {
		t.Helper()
		code, res := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/TWSE:2330?function=forecast&field="+kind+"&end="+date, nil)
		if code != 200 {
			t.Fatal(code, res)
		}
		return res["forecast"].(map[string]any)
	}
	ms := func(date string) int64 {
		at, err := time.Parse(time.RFC3339, date+"T00:00:00+08:00")
		if err != nil {
			t.Fatal(err)
		}
		return at.UnixMilli()
	}
	send := func(input map[string]any, status int) {
		t.Helper()
		code, res := otpHTTP(t, f.client, f.srv.URL, "POST", "/admin/pine-forecasts", input)
		if code != status {
			t.Fatal(code, res)
		}
	}
	if d := known("dividends", "2020-06-02"); len(d) != 0 {
		t.Fatal(d)
	}
	day := func(date string) float64 {
		at, _ := pineEventDay(date)
		return float64(at.UnixMilli())
	}
	if d := known("dividends", "2020-06-03"); d["amount"] != 2.5 || d["pay_date"] != day("2020-07-01") || d["ex_date"] != day("2020-06-17") {
		t.Fatal(d)
	}
	a := map[string]any{"kind": "earnings", "symbol": "TWSE:2330", "event_id": "FY2020-Q2", "source": "authorized test", "currency": "TWD",
		"available_at": ms("2020-06-04"), "fields": map[string]any{"time": ms("2020-07-15"), "eps": -3, "revenue": nil, "period_end_time": ms("2020-06-30")}}
	send(a, 200)
	send(a, 200)
	a["fields"] = map[string]any{"time": ms("2020-07-20"), "eps": -2, "revenue": 500}
	send(a, 409)
	a["available_at"] = ms("2020-06-25")
	send(a, 200)
	if e := known("earnings", "2020-06-03"); len(e) != 0 {
		t.Fatal(e)
	}
	if e := known("earnings", "2020-06-24"); e["eps"] != -3.0 || e["revenue"] != nil || e["time"] != float64(ms("2020-07-15")) {
		t.Fatal(e)
	}
	if e := known("earnings", "2020-06-26"); e["eps"] != -2.0 || e["revenue"] != 500.0 || e["period_end_time"] != nil {
		t.Fatal(e)
	}
	// A branch first reached after the announcement must still use the
	// initial calculation's snapshot. Restarting at release time sees revision 2.
	release := ms("2020-06-25")
	for _, step := range []struct {
		asOf int64
		eps  float64
	}{{release - 1, -3}, {release, -2}} {
		e := known("earnings", fmt.Sprintf("2020-06-26&as_of=%d", step.asOf))
		if e["eps"] != step.eps {
			t.Fatal(step, e)
		}
	}
	if e := known("earnings", "2020-07-20"); len(e) != 0 {
		t.Fatal(e)
	}
	a["available_at"] = ms("2020-07-10")
	a["cancelled"] = true
	delete(a, "fields")
	send(a, 200)
	if e := known("earnings", "2020-07-10"); len(e) != 0 {
		t.Fatal(e)
	}
	a["kind"] = "dividends"
	a["event_id"] = "TaiwanStockDividend/2020-06-23/cash"
	a["available_at"] = ms("2020-06-11")
	send(a, 200)
	if e := known("dividends", "2020-06-11"); len(e) != 0 {
		t.Fatal(e)
	}
	if e := known("dividends", "2020-06-10"); e["amount"] != 2.5 {
		t.Fatal(e)
	}
}

// TradingView's next dividend for TSMC on 2026-12-04 was 7.00000095: the
// FinMind notice's 7.00000137 to six decimal places, in the single precision
// its dividend series also uses (6.00003573 was 6.00003576 in March 2026).
func TestPineAnnouncedCashMatchesTheFeedPrecision(t *testing.T) {
	for in, want := range map[float64]float64{7.00000137: 7.00000095, 6.00003573: 6.00003576, 6: 6, 2.5: 2.5} {
		if got := pineAnnouncedCash(in); got != want {
			t.Errorf("%v: %v, want %v", in, got, want)
		}
	}
}

func TestPineEventDayIsTradingViewsStamp(t *testing.T) {
	at, err := pineEventDay("2026-12-10")
	if err != nil || at.In(time.FixedZone("Taipei", 8*3600)).Format("2006-01-02 15:04:05") != "2026-12-10 19:59:00" {
		t.Fatal(at, err)
	}
}
