package jobs

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"twstock/internal/provider"
	"twstock/internal/store"
)

// The months the source lacks come from MOPS's tables, the company's own
// month before the next year's table, and what the site has stays.
func TestRevenueCheck(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	withoutMOPSRequests(t)
	before := revenueTable
	t.Cleanup(func() { revenueTable = before })
	amount := func(thousands float64) *float64 { v := thousands * 1000; return &v }
	var asked []string
	broken, empty := true, ""
	revenueTable = func(_ context.Context, _ *provider.Official, board string, year, month int) (map[string]provider.MonthRevenue, error) {
		if board == "sii/0" {
			asked = append(asked, fmt.Sprintf("%d-%02d", year, month))
		}
		if broken {
			broken = false
			return nil, errors.New("連線失敗")
		}
		index := float64(year*12 + month)
		switch board {
		case "sii/0": // the source has 2330's, and differs on 2317's one month
			return map[string]provider.MonthRevenue{"2330": {Month: amount(index), Previous: amount(index - 1), LastYear: amount(index - 12)}}, nil
		case "rotc/0": // 6831 states a little more a year later; 3718 had none
			return map[string]provider.MonthRevenue{"6831": {Month: amount(index), Previous: amount(index - 1), LastYear: amount(index - 12 + .5)},
				"3718": {Month: amount(index), Previous: amount(0), LastYear: amount(0)}, "9999": {Month: amount(1)}}, nil
		}
		if board == "rotc/1" || board == empty {
			return map[string]provider.MonthRevenue{}, nil
		}
		return map[string]provider.MonthRevenue{"9998": {Month: amount(1)}}, nil
	}
	exec(`INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock'),('6831','邁科','emerging','stock'),('3718','中光電投控','tpex','stock');
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockMonthRevenue','2330',(m+interval '1 month')::date,'0',jsonb_build_object('revenue',(extract(year FROM m)*12+extract(month FROM m))*1000,'revenue_year',extract(year FROM m),'revenue_month',extract(month FROM m)),1
		FROM generate_series(date '2020-10-01',date '2026-11-01',interval '1 month') m WHERE m<>date '2022-05-01'`)
	run := func(now string, count int, start, end string) {
		t.Helper()
		at, _ := time.ParseInLocation(time.DateOnly, now, store.TaipeiNow().Location())
		for range 2 {
			if err := w.scheduleRevenueCheck(ctx, at); err != nil {
				t.Fatal(err)
			}
		}
		var n int
		var id int64
		var from, to, state string
		if err := s.DB.QueryRow(ctx, `SELECT count(*) OVER (),id,params->>'start',params->>'end' FROM jobs WHERE params->>'purpose'='revenue-check' ORDER BY id DESC LIMIT 1`).Scan(&n, &id, &from, &to); err != nil || n != count || from != start || to != end {
			t.Fatal(err, n, from, to)
		}
		for range 100 {
			exec(`UPDATE jobs SET state='running' WHERE id=$1`, id)
			var prepared bool
			s.DB.QueryRow(ctx, `SELECT COALESCE((checkpoint->>'prepared')::boolean,false) FROM jobs WHERE id=$1`, id).Scan(&prepared)
			w.revenueCheckStep(ctx, job{ID: id, Kind: "official", Prepared: prepared, Params: Params{Purpose: RevenueCheckPurpose, Start: from, End: to}})
			if s.DB.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, id).Scan(&state); state == "completed" || state == "completed_with_errors" {
				break
			}
		}
		if state != "completed" {
			t.Fatal(state)
		}
	}
	read := func(query string) (text string) {
		t.Helper()
		if err := s.DB.QueryRow(ctx, query).Scan(&text); err != nil {
			t.Fatal(err)
		}
		return text
	}
	run("2026-12-15", 1, revenueCheckFirst, "2026-10-01")
	if len(asked) != 62 || asked[0] != "2021-10" || asked[1] != "2021-10" || asked[61] != "2026-10" {
		t.Fatal(len(asked), asked[:3], asked[len(asked)-1])
	}
	// 6831 has 2020-09 to 2026-10, but the 2020 ones only as a later table
	// states them, without the months no table has; 2330's one gap is filled,
	// and nothing is made of a company the site does not know.
	if got := read(`SELECT string_agg(symbol||' '||n,', ' ORDER BY symbol) FROM (SELECT symbol,count(*) n FROM dataset_records WHERE dataset='TaiwanStockMonthRevenue' AND record_key='mops' GROUP BY symbol) x`); got != "2330 1, 3718 61, 6831 73" {
		t.Fatal(got)
	}
	month := func(symbol, date string) string {
		return read(`SELECT string_agg((payload->>'revenue_year')||'-'||(payload->>'revenue_month')||' '||(payload->>'revenue')::float8,' ') FROM dataset_records WHERE dataset='TaiwanStockMonthRevenue' AND symbol='` + symbol + `' AND date='` + date + `'`)
	}
	for _, tc := range [][3]string{{"2330", "2022-06-01", "2022-5 24269000"}, {"6831", "2020-11-01", "2020-10 24250500"}, {"6831", "2021-10-01", "2021-9 24261000"},
		{"6831", "2021-11-01", "2021-10 24262000"}, {"6831", "2026-11-01", "2026-10 24322000"}} {
		if got := month(tc[0], tc[1]); got != tc[2] {
			t.Errorf("%s of %s: %s, want %s", tc[0], tc[1], got, tc[2])
		}
	}
	if got := read(`SELECT count(*)||' '||sum(filled) FROM revenue_months`); got != "61 135" {
		t.Fatal(got)
	}
	// The next month's from the sixteenth on, once.
	exec(`UPDATE jobs SET updated_at=now()-interval '7 hours'`)
	run("2026-12-16", 2, "2026-11-01", "2026-11-01")
	exec(`UPDATE jobs SET updated_at=now()-interval '7 hours'`)
	if err := w.scheduleRevenueCheck(ctx, time.Date(2026, 12, 31, 8, 0, 0, 0, time.UTC)); err != nil {
		t.Fatal(err)
	}
	if got := read(`SELECT count(*)::text FROM jobs WHERE params->>'purpose'='revenue-check'`); got != "2" {
		t.Fatal("a month read already was queued again", got)
	}
	// A table that is empty is not a month without companies, but for the
	// foreign ones of the emerging market.
	empty = "otc/0"
	exec(`DELETE FROM revenue_months WHERE month='2026-11-01'; UPDATE jobs SET updated_at=now()-interval '7 hours'`)
	if err := w.scheduleRevenueCheck(ctx, time.Date(2026, 12, 31, 8, 0, 0, 0, time.UTC)); err != nil {
		t.Fatal(err)
	}
	var id int64
	s.DB.QueryRow(ctx, `SELECT max(id) FROM jobs WHERE params->>'purpose'='revenue-check'`).Scan(&id)
	var failure error
	for _, prepared := range []bool{false, true} {
		exec(`UPDATE jobs SET state='running' WHERE id=$1`, id)
		failure = w.revenueCheckStep(ctx, job{ID: id, Kind: "official", Prepared: prepared, Params: Params{Purpose: RevenueCheckPurpose, Start: "2026-11-01", End: "2026-11-01"}})
	}
	if failure == nil || !strings.Contains(failure.Error(), "是空的（otc/0）") {
		t.Fatal(failure)
	}
	// Tables that differ from the site on more than one company in twenty are
	// not the month's.
	if _, err := w.saveRevenues(ctx, time.Date(2026, 10, 1, 0, 0, 0, 0, time.UTC), map[string]provider.MonthRevenue{"2330": {Month: amount(5)}}); err == nil || !strings.Contains(err.Error(), "相差太多") {
		t.Fatal(err)
	}
}
