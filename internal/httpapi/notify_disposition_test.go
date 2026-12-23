package httpapi

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"twstock/internal/disposition"
	"twstock/internal/notify"
	"twstock/internal/realtime"
)

// 處置股推論: pushed when the evening's lists and figures are in, once, again
// when they change, and never after the day it is about has opened.
func TestNotifyDispositions(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	autoScreenMarket(t, f)
	ctx := context.Background()
	f.sql(t, `INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,source,revision) SELECT symbol,date,1,0,1,0,'test',1 FROM prices`)
	worker := &notify.Worker{S: f.app.S}
	told := []notify.Delivery{}
	look := func(clock string) []notify.Delivery {
		t.Helper()
		now, err := time.ParseInLocation("2006-01-02 15:04", clock, realtime.Taipei)
		if err != nil {
			t.Fatal(err)
		}
		told = nil
		if err = worker.Dispositions(ctx, now, func(ctx context.Context, d notify.Delivery) (notify.Delivery, error) {
			d, err := notify.Deliver(ctx, f.app.S, nil, nil, d)
			told = append(told, d)
			return d, err
		}); err != nil {
			t.Fatal(err)
		}
		return told
	}
	choose := func(end, watch bool) {
		t.Helper()
		if status, out := otpHTTP(t, f.client, f.srv.URL, "PUT", "/notify/tasks/disposition", map[string]any{"end": end, "channels": []string{"browser"}, "min_seconds": 0, "watch_only": watch}); status != 200 {
			t.Fatal(status, out)
		}
	}
	version := disposition.Default().ID
	candidate := func(symbol, level string, distance float64, thresholds string) {
		f.sql(t, `INSERT INTO disposition_watch(date,version,symbol,market,name,routes,needs_first,official,situation,level,distance,thresholds,evidence) VALUES('2026-12-22',$1,$2,'twse','示範','{}',false,true,'',$3,$4,$5,'{}')
			ON CONFLICT(date,version,symbol) DO UPDATE SET level=excluded.level`, version, symbol, level, distance, thresholds)
	}

	choose(true, false)
	f.sql(t, `INSERT INTO exchange_notice_imports(market,kind,start_date,end_date,imported_at,row_count) SELECT m,k,'2026-12-22','2026-12-22',now(),CASE WHEN k='attention' AND m='tpex' THEN 0 ELSE 3 END FROM unnest(ARRAY['twse','tpex']) m,unnest(ARRAY['attention','disposition','candidates']) k`)
	if got := look("2026-12-22 19:00"); len(got) != 0 {
		t.Fatal("before the lists were out", got)
	}
	f.sql(t, `UPDATE exchange_notice_imports SET row_count=5 WHERE kind='attention'`)
	if got := look("2026-12-22 20:00"); len(got) != 0 {
		t.Fatal("before 主力 was in", got)
	}
	f.sql(t, `UPDATE jobs SET state='completed' WHERE params->>'purpose'='chip-market-daily'`)
	worker = &notify.Worker{S: f.app.S}
	// Nobody is near: said as well, to a member who follows them all.
	got := look("2026-12-22 20:34")
	if len(got) != 1 || got[0].Title != "處置股推論：12/23 沒有候選股" || got[0].Body != "12/22 收盤後，沒有再被列一次注意就會處置的股票。" || got[0].Task.Kind != "disposition" {
		t.Fatalf("%+v", got)
	}
	if got = look("2026-12-22 20:35"); len(got) != 0 {
		t.Fatal("told twice", got)
	}
	// The lists are read again later in the evening.
	candidate("9002", "低", 9, `{}`)
	candidate("9001", "高", 0, `{"easiest":{"clause":1,"up":true,"price":38.5,"percent":2.5}}`)
	got = look("2026-12-22 21:30")
	if len(got) != 1 || got[0].Title != "處置股推論更新：12/23 起可能處置 2 檔" ||
		got[0].Body != "12/22 收盤後推論，可能性高 1 檔、低 1 檔。僅供參考，以交易所公告為準。\n【高】9001 示範1：收盤達 38.50 元以上（漲 2.50%）就會再列第一款\n【低】9002 示範2：明天的漲跌停內沒有會計入的情形" {
		t.Fatalf("%+v", got)
	}
	if got = look("2026-12-23 08:59"); len(got) != 0 {
		t.Fatal(got)
	}
	candidate("9002", "中", 5, `{}`)
	if got = look("2026-12-23 09:00"); len(got) != 0 {
		t.Fatal("told after the open", got)
	}
	if got = look("2026-12-23 07:40"); len(got) != 1 || !strings.Contains(got[0].Body, "高 1 檔、中 1 檔") {
		t.Fatalf("%+v", got)
	}

	// The watchlist's alone: nothing while none of them is near.
	f.sql(t, `DELETE FROM notify_disposition`)
	choose(true, true)
	if got = look("2026-12-22 21:40"); len(got) != 0 {
		t.Fatal(got)
	}
	f.sql(t, `INSERT INTO watchlists(user_id,symbol) VALUES($1,'9001')`, f.uid)
	if got = look("2026-12-22 21:41"); len(got) != 1 || got[0].Title != "處置股推論：12/23 起可能處置的自選股 1 檔" || strings.Contains(got[0].Body, "9002") {
		t.Fatalf("%+v", got)
	}
	f.sql(t, `DELETE FROM notify_disposition`)
	choose(false, false)
	if got = look("2026-12-22 21:42"); len(got) != 0 {
		t.Fatal("turned off", got)
	}
}
