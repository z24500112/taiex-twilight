package jobs

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"twstock/internal/provider"
)

// A day is settled when both exchanges' lists are there and hold every stock
// the site has a balance of; a listed one without a balance is a gap, asked
// about again until its balance is in.
func TestMarginCheck(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	// 1341 has no margin trading, 6000 is listed and its balance of the 24th
	// has not come, 7000 is on the emerging market.
	exec(`INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock'),('1341','富林','twse','stock'),('6000','上櫃','tpex','stock'),('0050','基金','twse','etf'),('7000','興櫃','emerging','stock');
 INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d::date,true,'test' FROM unnest(ARRAY['2026-12-22','2026-12-23','2026-12-24','2026-12-25']) d;
 INSERT INTO prices(symbol,date,close,volume,market,source,revision) SELECT symbol,date,10,5000,instruments.market,'test',1 FROM instruments,calendar;
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockMarginPurchaseShortSale',p.symbol,p.date,'0','{"MarginPurchaseTodayBalance":5}',1 FROM prices p WHERE p.symbol IN ('2330','6000','0050') AND p.date<'2026-12-25' AND NOT (p.symbol='6000' AND p.date='2026-12-24');
 INSERT INTO dataset_schedule_runs(dataset,target_date,due_at,state) VALUES('TaiwanStockMarginPurchaseShortSale','2026-12-24',now(),'completed')`)
	lists, asked := marginLists, []string{}
	defer func() { marginLists = lists }()
	marginLists = func(_ context.Context, _ *provider.Official, day time.Time) (map[string]bool, bool, map[string]bool, bool, error) {
		date := day.Format(time.DateOnly)
		asked = append(asked, date)
		twse := map[string]bool{"2330": true, "0050": true, "9999": true}
		switch {
		case date == "2026-12-22":
			// Cut short: the site has balances of a stock it leaves out.
			delete(twse, "2330")
		case date == "2026-12-23" && len(asked) < 3:
			return nil, false, nil, false, errors.New("連線失敗")
		}
		return twse, true, map[string]bool{"6000": true}, true, nil
	}
	run := func(count int, start, end string) {
		t.Helper()
		for range 2 {
			if err := w.scheduleMarginCheck(ctx); err != nil {
				t.Fatal(err)
			}
		}
		var n int
		var id int64
		var from, to, state string
		if err := s.DB.QueryRow(ctx, `SELECT count(*) OVER (),id,params->>'start',params->>'end' FROM jobs WHERE params->>'purpose'='margin-check' ORDER BY id DESC LIMIT 1`).Scan(&n, &id, &from, &to); err != nil || n != count || from != start || to != end {
			t.Fatal(err, n, from, to)
		}
		for range 20 {
			exec(`UPDATE jobs SET state='running' WHERE id=$1`, id)
			var prepared bool
			s.DB.QueryRow(ctx, `SELECT COALESCE((checkpoint->>'prepared')::boolean,false) FROM jobs WHERE id=$1`, id).Scan(&prepared)
			w.marginCheckStep(ctx, job{ID: id, Kind: "official", Prepared: prepared, Params: Params{Purpose: MarginCheckPurpose, Start: from, End: to}})
			if s.DB.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, id).Scan(&state); state == "completed" || state == "completed_with_errors" {
				break
			}
		}
		if state != "completed" {
			t.Fatal(state)
		}
	}
	settled := func() (out string) {
		s.DB.QueryRow(ctx, `SELECT string_agg(date||' '||twse||' '||tpex||' '||gaps::text,'; ' ORDER BY date) FROM margin_days`).Scan(&out)
		return
	}
	run(1, marginCheckFirst, "2026-12-24")
	if got := settled(); got != "2026-12-23 3 1 {}; 2026-12-24 3 1 {6000}" || strings.Join(asked, ",") != "2026-12-24,2026-12-23,2026-12-23,2026-12-22" {
		t.Fatal(got, asked)
	}
	var doubt string
	s.DB.QueryRow(ctx, `SELECT message FROM job_items WHERE start_date='2026-12-22' AND dataset='margin-list'`).Scan(&doubt)
	if !strings.Contains(doubt, "清單可能不完整：本站有 1 檔的融資融券資料，清單卻沒列（2330）") {
		t.Fatal(doubt)
	}
	// The next day's balances, and the one that was late: the settled day is
	// not asked about again.
	asked = []string{"", ""}
	exec(`INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockMarginPurchaseShortSale',p.symbol,p.date,'0','{"MarginPurchaseTodayBalance":5}',1 FROM prices p WHERE p.symbol IN ('2330','6000','0050') AND p.date>='2026-12-24' ON CONFLICT DO NOTHING`)
	exec(`INSERT INTO dataset_schedule_runs(dataset,target_date,due_at,state) VALUES('TaiwanStockMarginPurchaseShortSale','2026-12-25',now(),'completed')`)
	run(2, "2026-12-15", "2026-12-25")
	if got := settled(); got != "2026-12-23 3 1 {}; 2026-12-24 3 1 {}; 2026-12-25 3 1 {}" || strings.Join(asked, ",") != ",,2026-12-25,2026-12-24,2026-12-22" {
		t.Fatal(got, asked)
	}
}
