package httpapi

import (
	"context"
	"math"
	"net/http"
	"net/url"
	"os"
	"testing"
	"time"
	"twstock/internal/marketdata"
)

func seedMarket(t *testing.T, f *recoveryFixture) {
	t.Helper()
	ctx := context.Background()
	tx, e := f.app.S.DB.Begin(ctx)
	if e != nil {
		t.Fatal(e)
	}
	defer tx.Rollback(ctx)
	marketdata.SaveContract(ctx, tx, "202611", "TXFK6", "2026-11-18", "測試到期日")
	for d := marketdata.Day("2026-01-01"); !d.After(marketdata.Day("2026-12-31")); d = d.AddDate(0, 0, 1) {
		tx.Exec(ctx, `INSERT INTO market_calendar(date,is_open,source) VALUES($1,$2,'測試日曆')`, d.Format("2006-01-02"), d.Weekday() != time.Saturday && d.Weekday() != time.Sunday)
	}
	for i := 0; i < 240; i++ {
		d := marketdata.Day("2026-01-01").AddDate(0, 0, i)
		if d.Weekday() == time.Saturday || d.Weekday() == time.Sunday {
			continue
		}
		for _, product := range []string{"TX", "TAIEX", "TPEX"} {
			p := 100. + float64(i) + math.Sin(float64(i))*10
			h, l, cl := p+10, p-3, p+2
			vol := float64(1000 + i*10)
			b := marketdata.Bar{Product: product, Date: d.Format("2006-01-02"), Session: "day", Start: d.Add(9 * time.Hour), End: d.Add(13*time.Hour + 30*time.Minute), Open: &p, High: &h, Low: &l, Close: &cl, Source: "official", Missing: []string{}}
			if product == "TX" {
				b.Contract = "202611"
				b.Volume = &vol
			}
			if e = marketdata.SaveBar(ctx, tx, b, "day"); e != nil {
				t.Fatal(e)
			}
		}
	}
	for _, product := range []string{"TX", "TAIEX", "TPEX"} {
		for i := 0; i < 270; i++ {
			if i >= 80 && i < 85 {
				continue
			}
			ts := marketdata.Day("2026-11-11").Add(9*time.Hour + time.Duration(i)*time.Minute)
			p := 42000 + math.Sin(float64(i)/10)*100
			h, l, cl := p+15, p-15, p+4
			v := float64(100 + i)
			b := marketdata.Bar{Product: product, Date: "2026-11-11", Session: "day", Start: ts, End: ts.Add(time.Minute), Open: &p, High: &h, Low: &l, Close: &cl, Source: "official", Missing: []string{}}
			if product == "TX" {
				b.Contract = "202611"
				b.Volume = &v
			}
			if e = marketdata.SaveBar(ctx, tx, b, "1"); e != nil {
				t.Fatal(e)
			}
		}
	}
	if e = tx.Commit(ctx); e != nil {
		t.Fatal(e)
	}
}
func TestMarketAPIUnitsIsolationAndWatchGroups(t *testing.T) {
	f := recoverySetup(t)
	seedMarket(t, f)
	code, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/market-data/IDX:TAIEX/history?interval=5&date=2026-11-11", nil)
	if code != 200 || out["quantity_unit"] != nil || out["price_unit"] != "點" {
		t.Fatal(code, out)
	}
	code, out = otpHTTP(t, f.client, f.srv.URL, "GET", "/market-data/FUT:TX:NEAR/history?interval=5&date=2026-11-11", nil)
	if code != 200 || out["quantity_unit"] != "口" || len(out["items"].([]any)) == 0 {
		t.Fatal(code, out)
	}
	code, out = otpHTTP(t, f.client, f.srv.URL, "POST", "/watchlist-groups", map[string]any{"name": "指數期貨"})
	if code != 200 {
		t.Fatal(code, out)
	}
	group := out["id"]
	code, out = otpHTTP(t, f.client, f.srv.URL, "POST", "/watchlists/import", map[string]any{"symbols": []string{"IDX:TAIEX", "FUT:TX:NEAR", "FUT:TX:202611"}, "group_ids": []any{group}})
	if code != 200 || out["added"] != float64(3) {
		t.Fatal(code, out)
	}
	f.sql(t, `UPDATE users SET role='member' WHERE id=$1`, f.uid)
	code, _ = otpHTTP(t, f.client, f.srv.URL, "POST", "/market-data/import", map[string]any{"symbol": "FUT:TX:NEAR", "dataset": "minute", "start": "2026-11-11", "end": "2026-11-11"})
	if code != 403 {
		t.Fatal("member import", code)
	}
	code, out = otpHTTP(t, f.client, f.srv.URL, "GET", "/market-data/FUT:TX:NEAR/history?interval=60&date=2026-11-11", nil)
	if code != 200 {
		t.Fatal(code, out)
	}
	if f.count(t, `SELECT count(*) FROM jobs`) > 0 {
		t.Fatal("viewing started downloads")
	}
}

// Opt-in disposable schema; the fixture's password+OTP login is never a production session.
func TestMarketPreview(t *testing.T) {
	if os.Getenv("MARKET_PREVIEW") != "1" {
		t.Skip("UI preview only")
	}
	f := recoverySetup(t)
	seedMarket(t, f)
	f.app.WebDir = "/preview-web"
	if dir := os.Getenv("MARKET_PREVIEW_WEB"); dir != "" {
		f.app.WebDir = dir
	}
	f.sql(t, `INSERT INTO intraday_recovery(kind,symbol,session,trading_date,query_date,dataset,gap_start,gap_end,due_at) VALUES('market','TAIEX','day','2026-11-11','2026-11-11','taiex_minute','2026-11-11 10:20+08','2026-11-11 10:25+08','2026-11-11 16:00+08')`)
	f.app.PublicOrigin = "http://127.0.0.1:8081"
	f.app.AdditionalOrigins = []string{"http://127.0.0.1:8081", "http://127.0.0.1:8080"}
	mux := http.NewServeMux()
	done := make(chan bool, 1)
	fixtureURL, _ := url.Parse(f.srv.URL)
	mux.HandleFunc("GET /__qa/enter", func(w http.ResponseWriter, r *http.Request) {
		for _, c := range f.client.client.Jar.Cookies(fixtureURL) {
			c.Path = "/"
			http.SetCookie(w, c)
		}
		http.Redirect(w, r, "/?market_id=IDX:TAIEX&market_interval=1", 302)
	})
	mux.HandleFunc("POST /__qa/finish", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(204)
		select {
		case done <- true:
		default:
		}
	})
	mux.Handle("/", f.app.Handler())
	addr := os.Getenv("MARKET_PREVIEW_ADDR")
	if addr == "" {
		addr = ":8080"
	}
	srv := &http.Server{Addr: addr, Handler: mux}
	go srv.ListenAndServe()
	defer srv.Shutdown(context.Background())
	t.Log("isolated market UI ready")
	select {
	case <-done:
	case <-time.After(30 * time.Minute):
	}
}
