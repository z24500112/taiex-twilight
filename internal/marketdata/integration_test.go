package marketdata

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"net/url"
	"os"
	"sync"
	"testing"
	"time"
	"twstock/internal/store"
)

func testStore(t *testing.T) *store.Store {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	ctx := context.Background()
	admin, e := pgxpool.New(ctx, dsn)
	if e != nil {
		t.Fatal(e)
	}
	schema := fmt.Sprintf("twstock_market_test_%d", time.Now().UnixNano())
	quoted := pgx.Identifier{schema}.Sanitize()
	if _, e = admin.Exec(ctx, "CREATE SCHEMA "+quoted); e != nil {
		t.Fatal(e)
	}
	u, _ := url.Parse(dsn)
	q := u.Query()
	q.Set("search_path", schema)
	u.RawQuery = q.Encode()
	s, e := store.Open(ctx, u.String())
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { s.DB.Close(); admin.Exec(ctx, "DROP SCHEMA "+quoted+" CASCADE"); admin.Close() })
	return s
}

func TestCalendarRepairReclassifiesRawWithoutRedownload(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := &Worker{S: s}
	c := testCalendar()
	wrong := testCalendar()
	wrong["2026-10-23"] = true
	raw := []map[string]any{{"date": "2026-10-22", "minute": "15:00:00", "contract_date": "202611", "open": 100., "high": 102., "low": 99., "close": 101., "volume": 4.}}
	task := Task{Product: "TX", Dataset: "future_minute", Start: "2026-10-22", End: "2026-10-22"}
	bars, _ := Normalize(task, raw, wrong)
	if len(bars) != 1 || bars[0].Date != "2026-10-23" {
		t.Fatal(bars)
	}
	p, _ := json.Marshal(raw)
	s.DB.Exec(ctx, `INSERT INTO market_raw(dataset,query_date,payload) VALUES('TX:future_minute','2026-10-22',$1)`, p)
	tx, _ := s.DB.Begin(ctx)
	if err := SaveBar(ctx, tx, bars[0], "1"); err != nil {
		t.Fatal(err)
	}
	tx.Commit(ctx)
	if err := w.rebuildCalendarHistory(ctx, c); err != nil {
		t.Fatal(err)
	}
	if err := w.rebuildCalendarHistory(ctx, c); err != nil {
		t.Fatal("not idempotent", err)
	}
	var date string
	var n int
	if err := s.DB.QueryRow(ctx, `SELECT max(trading_date)::text,count(*) FROM market_bars`).Scan(&date, &n); err != nil || date != "2026-10-27" || n != 1 {
		t.Fatal(date, n, err)
	}
	var saved []byte
	s.DB.QueryRow(ctx, `SELECT payload FROM market_raw`).Scan(&saved)
	var source []map[string]any
	json.Unmarshal(saved, &source)
	if len(source) != 1 || source[0]["date"] != "2026-10-22" {
		t.Fatal("raw evidence changed", source)
	}
}

func TestMarketPersistenceLeaseAndOfficialCorrection(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := &Worker{S: s}
	c := testCalendar()
	for d, open := range c {
		if len(d) == 10 {
			if _, e := s.DB.Exec(ctx, `INSERT INTO market_calendar(date,is_open,source) VALUES($1,$2,'test')`, d, open); e != nil {
				t.Fatal(e)
			}
		}
	}
	task := Task{Product: "TAIEX", Dataset: "index_daily", Start: "2026-11-11", End: "2026-11-11"}
	id, e := w.Queue(ctx, "test", task.End, []Task{task}, nil)
	if e != nil {
		t.Fatal(e)
	}
	id2, e := w.Queue(ctx, "test", task.End, []Task{task}, nil)
	if e != nil || id != id2 {
		t.Fatal("duplicate queue", e)
	}
	var claimed []Task
	var mu sync.Mutex
	var wg sync.WaitGroup
	for n := 0; n < 4; n++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			a, e := w.claim(ctx)
			if e == nil {
				mu.Lock()
				claimed = append(claimed, a)
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if len(claimed) != 1 {
		t.Fatal("double claim", claimed)
	}
	task = claimed[0]
	s.DB.Exec(ctx, `UPDATE job_items SET lease_until=now()-interval '1 second' WHERE id=$1`, task.ID)
	rows := []map[string]any{{"date": "2026-11-11", "open": 100., "max": 110., "min": 99., "close": 108., "Trading_Volume": 1000.}}
	if _, e = w.save(ctx, task, rows, c); e == nil {
		t.Fatal("expired worker committed")
	}
	next, e := w.claim(ctx)
	if e != nil || next.Execution == task.Execution {
		t.Fatal("failed lease recovery", e)
	}
	if _, e = w.save(ctx, next, rows, c); e != nil {
		t.Fatal(e)
	}
	w.progress(ctx)
	var state string
	s.DB.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, id).Scan(&state)
	if state != "completed" {
		t.Fatal(state)
	}
	h, e := (Repository{s}).History(ctx, "IDX:TAIEX", "day", "2026-11-11", "all")
	if e != nil || len(h.Items) != 1 || h.Items[0].Volume != nil || *h.Items[0].MarketVolume != 1000 {
		t.Fatal(h, e)
	}
	revision := h.Items[0].Revision
	id, e = w.Queue(ctx, "correction", task.End, []Task{task}, nil)
	if e != nil {
		t.Fatal(e)
	}
	a, e := w.claim(ctx)
	if e != nil {
		t.Fatal(e)
	}
	rows[0]["close"] = 109.
	if _, e = w.save(ctx, a, rows, c); e != nil {
		t.Fatal(e)
	}
	h, e = (Repository{s}).History(ctx, "IDX:TAIEX", "day", "2026-11-11", "all")
	if e != nil || len(h.Items) != 1 || *h.Items[0].Close != 109 || h.Items[0].Revision <= revision {
		t.Fatal("correction", h, e)
	}
	// Formal bars win without changing sampled evidence or the stock prices table.
	tx, _ := s.DB.Begin(ctx)
	sample := makeBar("2026-11-11 08:45:00", 100, 2)
	sample.Source = "sampled"
	SaveContract(ctx, tx, "202611", "TXFK6", "2026-11-18", "test")
	if e = SaveBar(ctx, tx, sample, "1"); e != nil {
		t.Fatal(e)
	}
	sample.Source = "official"
	sample.Close = ptr(102)
	sample.High = ptr(103)
	SaveBar(ctx, tx, sample, "1")
	tx.Commit(ctx)
	h, e = (Repository{s}).History(ctx, "FUT:TX:NEAR", "1", "2026-11-11", "all")
	if e != nil || len(h.Items) != 1 || h.Items[0].Source != "official" || *h.Items[0].Volume != 2 {
		t.Fatal(h, e)
	}
	var count int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM prices`).Scan(&count)
	if count != 0 {
		t.Fatal("stock prices polluted")
	}
	// Pause prevents new claims; no scheduler retry can unpause.
	id, _ = w.Queue(ctx, "paused", task.End, []Task{task}, nil)
	s.DB.Exec(ctx, `UPDATE jobs SET state='paused' WHERE id=$1`, id)
	w.progress(ctx)
	if _, e = w.claim(ctx); e == nil {
		t.Fatal("paused job claimed")
	}
}
func TestMarketScheduleDueTimesAndRestart(t *testing.T) {
	s := testStore(t)
	w := &Worker{S: s}
	ctx := context.Background()
	s.DB.Exec(ctx, `INSERT INTO market_calendar VALUES('2026-11-11',true,true,'test',now())`)
	if e := w.schedule(ctx, stamp("2026-11-11", "15:59")); e != nil {
		t.Fatal(e)
	}
	var n int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM jobs`).Scan(&n)
	if n != 0 {
		t.Fatal("early jobs")
	}
	if e := w.schedule(ctx, stamp("2026-11-11", "16:00")); e != nil {
		t.Fatal(e)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM jobs`).Scan(&n)
	if n != 1 {
		t.Fatal(n)
	}
	w.schedule(ctx, stamp("2026-11-11", "16:00"))
	s.DB.QueryRow(ctx, `SELECT count(*) FROM jobs`).Scan(&n)
	if n != 1 {
		t.Fatal("restart duplicated")
	}
	w.schedule(ctx, stamp("2026-11-11", "17:40"))
	s.DB.QueryRow(ctx, `SELECT count(*) FROM jobs`).Scan(&n)
	if n != 6 {
		t.Fatal("schedule", n)
	}
}
