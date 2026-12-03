package marketdata

import (
	"archive/zip"
	"bytes"
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"golang.org/x/text/encoding/traditionalchinese"
	"twstock/internal/store"
)

func exchangeFixture(t *testing.T, rows string) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	f, e := w.Create("Daily_2026_11_16.csv")
	if e != nil {
		t.Fatal(e)
	}
	csv := "成交日期,商品代號,到期月份(週別),成交時間,成交價格,成交數量(B+S)\n" + rows
	data, e := traditionalchinese.Big5.NewEncoder().Bytes([]byte(csv))
	if e != nil {
		t.Fatal(e)
	}
	if _, e = f.Write(data); e != nil {
		t.Fatal(e)
	}
	if e = w.Close(); e != nil {
		t.Fatal(e)
	}
	return buf.Bytes()
}
func TestTXArchivePhysicalDatesAndOutrightSides(t *testing.T) {
	c := testCalendar()
	rows := "20261113,TX ,202611,150002,100,6\n20261114,TX,202611,012301,101,2\n20261116,TX,202611,084503,108,8\n20261116,TX,202611/202612,084503,108,4\n"
	m, e := parseTXArchive(exchangeFixture(t, rows), "2026-11-16", c)
	if e != nil {
		t.Fatal(e)
	}
	k := m[tickSession{"202611", "night"}]
	if len(m) != 2 || k["202611131500"] != 3 || k["202611140123"] != 1 || m[tickSession{"202611", "day"}]["202611160845"] != 4 {
		t.Fatal(m)
	}
	for _, bad := range []string{"20261115,TX,202611,084503,108,8\n", "20261116,TX,202611,084503,108,3\n", "20261116,TX,202611,bad,108,2\n"} {
		if _, e = parseTXArchive(exchangeFixture(t, rows+bad), "2026-11-16", c); e == nil {
			t.Fatal("accepted malformed archive")
		}
	}
}
func TestSparseFuturesCertifiedFromSavedMinutes(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	c := testCalendar()
	date := "2026-11-17"
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, e := s.DB.Exec(ctx, sql, args...); e != nil {
			t.Fatal(e)
		}
	}
	exec(`INSERT INTO jobs(id,kind,state,params) VALUES(10,'market_data','running','{"purpose":"future_minute","end":"2026-11-17"}');
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date,state,execution_id,lease_until,row_count) VALUES(10,'TX','future_minute','2026-11-17','2026-11-17','pending',NULL,NULL,2),(10,'TX','future_minute','2026-11-16','2026-11-16','superseded',NULL,NULL,1);
 INSERT INTO market_completeness(product,dataset,query_date,state,rows) VALUES('TX','future_minute','2026-11-17','partial',2);
 INSERT INTO tx_tick_archives(trading_date,next_check) VALUES('2026-11-17',now());
 INSERT INTO tx_tick_sessions VALUES('2026-11-17','202611','night','{"202611162000":10,"202611170100":3}'),('2026-11-17','202611','day','{"202611170845":4,"202611170910":1}');
 INSERT INTO market_contracts(product,month,expires_on) VALUES('TX','202611','2026-11-18')`)
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		t.Fatal(e)
	}
	for _, v := range []struct {
		clock, session string
		vol            float64
	}{{"01:00:00", "night", 3}, {"08:45:00", "day", 4}} {
		b := makeBar(date+" "+v.clock, 100, v.vol)
		b.Contract = "202611"
		b.Date = date
		b.Session = v.session
		if e = SaveBar(ctx, tx, b, "1"); e != nil {
			t.Fatal(e)
		}
	}
	if e = tx.Commit(ctx); e != nil {
		t.Fatal(e)
	}
	task, e := w.claim(ctx)
	if e != nil || task.Through != date {
		t.Fatal(task, e)
	}
	now := stamp(date, "18:00")
	check := func(want bool) {
		t.Helper()
		ok, e := w.finishVerifiedFutures(ctx, task, c, now)
		if e != nil || ok != want {
			t.Fatal(ok, e)
		}
	}
	check(false) // There really was a 09:10 trade.
	exec(`UPDATE tx_tick_sessions SET volumes='{"202611170845":3,"202611170910":1}' WHERE session='day'`)
	check(false) // Equal total, wrong minute distribution.
	exec(`UPDATE tx_tick_sessions SET volumes='{"202611170845":4}' WHERE session='day'`)
	all := task
	all.Through = ""
	if ok, e := w.finishVerifiedFutures(ctx, all, c, now); e != nil || ok {
		t.Fatal("unpublished next-day night", ok, e)
	}
	check(true)
	w.progress(ctx)
	var state, coverage string
	var done int
	if e = s.DB.QueryRow(ctx, `SELECT j.state,j.done,c.state FROM jobs j CROSS JOIN market_completeness c WHERE j.id=10`).Scan(&state, &done, &coverage); e != nil || state != "completed" || done != 2 || coverage != "waiting_publication" {
		t.Fatal(state, done, coverage, e)
	}
	if _, e = w.claimAt(ctx, time.Now().Add(time.Hour)); e != pgx.ErrNoRows {
		t.Fatal("reclaimed completed item", e)
	}
}

func TestFuturesEveningBelongsToNextRelease(t *testing.T) {
	ctx := context.Background()
	s := testStore(t)
	w := Worker{S: s}
	const first, next = "2026-11-19", "2026-11-20"
	task := Task{Product: "TX", Dataset: "future_minute", Start: first, End: first}
	queue := func(day string) int64 {
		t.Helper()
		id, err := w.Queue(ctx, task.Dataset, day, []Task{task}, nil)
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	original := queue(first)
	if _, err := s.DB.Exec(ctx, `INSERT INTO intraday_recovery(kind,symbol,contract,session,trading_date,query_date,dataset,gap_start,gap_end,due_at)
 VALUES('market','TX','202612','night','2026-11-20','2026-11-19','future_minute','2026-11-19 17:23+08','2026-11-19 17:24+08','2026-11-20 16:40+08')`); err != nil {
		t.Fatal(err)
	}
	target := store.RecoveryTarget{Kind: "market", Symbol: "TX", Dataset: task.Dataset, Date: first}
	due := stamp(next, "16:40")
	match := func(at time.Time, want int64) {
		t.Helper()
		got, err := s.RecoveryJob(ctx, target, at)
		if err != nil || got != want {
			t.Fatalf("at %s: got %d (%v), want %d", at, got, err, want)
		}
	}
	match(due.Add(-time.Second), original)
	match(due, 0)
	second := queue(next)
	if second == original || queue(next) != second {
		t.Fatal("incorrect evening ownership", original, second)
	}
	match(due, second)
}

func TestHistoricalTickSlicesAndMissingMinute(t *testing.T) {
	c := testCalendar()
	row := func(stamp, month, volume string) map[string]any {
		return map[string]any{"date": stamp, "futures_id": "TX", "contract_date": month, "volume": volume}
	}
	const physical = "2026-11-13"
	early := row(physical+" 08:45:01", "202611", "1")
	rows := []map[string]any{early, early, row(physical+" 15:02:03", "202611", "6"), row(physical+" 15:02:02", "202611/202612", "4")}
	ticks, err := historicalTXMinutes(rows, physical, c)
	if err != nil || len(ticks) != 2 || ticks[store.TickSlice{Contract: "202611", TradingDay: "2026-11-16", Session: "night"}]["202611131502"] != 3 {
		t.Fatal(ticks, err)
	}
	_, err = historicalTXMinutes(rows[:1], physical, c)
	if err == nil {
		t.Fatal("unbalanced volume accepted")
	}
	s := testStore(t)
	ctx := context.Background()
	err = pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if err := store.SaveMinuteTicks(ctx, tx, "TX", physical, ticks); err != nil {
			return err
		}
		b := makeBar(physical+" 08:45:00", 100, 1)
		b.Contract = "202611"
		b.Date = physical
		b.Session = "day"
		return SaveBar(ctx, tx, b, "1")
	})
	if err != nil {
		t.Fatal(err)
	}
	var day, night bool
	var full *bool
	if err = s.DB.QueryRow(ctx, `SELECT tx_tick_volume_matches('202611',$1,'day',$1),tx_tick_volume_matches('202611','2026-11-16','night',$1),tx_tick_volume_matches('202611','2026-11-16','night',NULL)`, physical).Scan(&day, &night, &full); err != nil || !day || night || full != nil {
		t.Fatal(day, night, full, err)
	}
}
