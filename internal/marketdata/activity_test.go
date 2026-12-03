package marketdata

import (
	"context"
	"encoding/json"
	"math"
	"sync"
	"testing"
	"time"
)

func activityFixture(date string) []map[string]any {
	rows := []map[string]any{}
	for n := 0; n <= 3240; n++ {
		rows = append(rows, map[string]any{"date": date, "Time": stamp(date, "09:00").Add(time.Duration(n) * 5 * time.Second).Format("15:04:05"), "TotalDealVolume": float64(n * 2), "TotalDealMoney": float64(n) / 10})
	}
	return rows
}
func TestActivityNormalizationAndMissing(t *testing.T) {
	task := Task{Product: "TAIEX", Dataset: activityDataset, Start: "2026-11-11", End: "2026-11-11"}
	raw := activityFixture(task.Start)
	rows, e := normalizeActivity(task, raw, testCalendar())
	if e != nil || len(rows) != 271 {
		t.Fatal(len(rows), e)
	}
	total, money := 0., 0.
	for _, a := range rows {
		if a.Volume == nil || a.Amount == nil {
			t.Fatal(a)
		}
		total += *a.Volume
		money += *a.Amount
	}
	if total != 6480000 || math.Abs(money-324e6) > .001 {
		t.Fatal(total, money)
	}
	if *rows[0].Volume != 22000 || *rows[270].Volume != 2000 {
		t.Fatal("opening or closing shifted")
	}
	// Genuine repeated cumulative readings produce a known zero, not an unknown.
	for _, r := range raw {
		r["TotalDealVolume"] = 0.
		r["TotalDealMoney"] = 0.
	}
	rows, e = normalizeActivity(task, raw, testCalendar())
	if e != nil || *rows[10].Volume != 0 {
		t.Fatal(e, rows[10])
	}
	// A missing five-second reading invalidates only the affected minute.
	raw = activityFixture(task.Start)
	raw = append(raw[:66], raw[67:]...)
	rows, e = normalizeActivity(task, raw, testCalendar())
	if e != nil || rows[5].Volume != nil || rows[6].Volume == nil {
		t.Fatal(e, rows[5:7])
	}
	raw[0]["TotalDealVolume"] = -1.
	if _, e = normalizeActivity(task, raw, testCalendar()); e == nil {
		t.Fatal("negative cumulative accepted")
	}
}
func TestActivityDeltaBoundaries(t *testing.T) {
	at := stamp("2026-11-11", "10:00:00")
	for _, tc := range []struct {
		name          string
		before, after time.Time
		old, current  float64
		want          *float64
	}{
		{"normal", at, at.Add(10 * time.Second), 10, 12, ptr(2)},
		{"zero", at, at.Add(10 * time.Second), 10, 10, ptr(0)},
		{"duplicate", at, at, 10, 12, nil}, {"out-of-order", at, at.Add(-time.Second), 10, 12, nil},
		{"timeout", at, at.Add(time.Minute), 10, 12, nil}, {"reset", at, at.Add(time.Second), 10, 1, nil},
		{"next-day", at, at.AddDate(0, 0, 1), 10, 12, nil},
		{"closing-auction", stamp("2026-11-11", "13:25:00"), stamp("2026-11-11", "13:30:00"), 10, 15, ptr(5)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			v := activityDelta(ptr(tc.old), ptr(tc.current), tc.before, tc.after, 25*time.Second)
			if (v == nil) != (tc.want == nil) || v != nil && *v != *tc.want {
				t.Fatal(v, tc.want)
			}
		})
	}
}
func TestActivityAggregation(t *testing.T) {
	bars := []Bar{}
	for i := 0; i < 5; i++ {
		b := makeBar("2026-11-11 09:00:00", 100, 2)
		b.Start = b.Start.Add(time.Duration(i) * time.Minute)
		b.End = b.Start.Add(time.Minute)
		b.Product = "TAIEX"
		b.Contract = ""
		b.Volume = nil
		b.MarketVolume = ptr(1000)
		b.Amount = ptr(2000)
		b.MarketVolumeSource = "official"
		bars = append(bars, b)
	}
	out := Aggregate(bars, 5, testCalendar(), stamp("2026-11-11", "14:00"))
	if len(out) != 1 || *out[0].MarketVolume != 5000 || *out[0].Amount != 10000 {
		t.Fatal(out)
	}
	bars[3].MarketVolume = nil
	out = Aggregate(bars, 5, testCalendar(), stamp("2026-11-11", "14:00"))
	if out[0].MarketVolume != nil || out[0].Amount == nil {
		t.Fatal("metric completeness conflated", out)
	}
	bars = append(bars[:2], bars[3:]...)
	out = Aggregate(bars, 5, testCalendar(), stamp("2026-11-11", "14:00"))
	if out[0].Amount != nil {
		t.Fatal("gap sum presented complete", out)
	}
}

func TestSampledIndexActivityAndIndependentPrice(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	date := "2026-11-11"
	c := testCalendar()
	if _, e := s.DB.Exec(ctx, `INSERT INTO market_calendar(date,is_open,source) VALUES($1,true,'test')`, date); e != nil {
		t.Fatal(e)
	}
	sample := func(clock string, v float64) {
		at := stamp(date, clock)
		w.sampleAt(ctx, "TAIEX", "", map[string]any{"source_time": at.Format(time.RFC3339), "close": 100., "total_volume": v, "total_amount": v * 100000}, c, true, stamp(date, "09:03"))
	}
	sample("09:01:50", 10)
	sample("09:02:00", 11)
	sample("09:02:10", 13)
	sample("09:02:10", 13)
	sample("09:02:05", 12) // unchanged / out-of-order
	h, e := (Repository{s}).History(ctx, "IDX:TAIEX", "1", date, "all")
	if e != nil || len(h.Items) != 2 || h.Items[0].MarketVolume != nil || *h.Items[1].MarketVolume != 3000 || *h.Items[1].Amount != 300000 {
		t.Fatal(h, e)
	}
	var quote []byte
	s.DB.QueryRow(ctx, `SELECT payload FROM market_quotes WHERE product='TAIEX'`).Scan(&quote)
	var q map[string]any
	json.Unmarshal(quote, &q)
	if q["market_volume"] != 13000. || q["market_amount"] != 1300000. || q["total_amount"] != 1300000. {
		t.Fatal(q)
	}
	tx, _ := s.DB.Begin(ctx)
	b := h.Items[1]
	b.MarketVolume = nil
	b.Amount = nil
	b.Source = "official"
	b.Close = ptr(101)
	b.High = ptr(101)
	if e = SaveBar(ctx, tx, b, "1"); e != nil {
		t.Fatal(e)
	}
	tx.Commit(ctx)
	h, e = (Repository{s}).History(ctx, "IDX:TAIEX", "1", date, "all")
	if e != nil || h.Items[1].Source != "official" || h.Items[1].MarketVolumeSource != "sampled" || *h.Items[1].MarketVolume != 3000 {
		t.Fatal("price replaced quantity", h, e)
	}
	a := Activity{Product: "TAIEX", Date: date, Session: "day", Start: b.Start, Source: "official", Volume: ptr(4000), Amount: ptr(400000), Missing: []string{}}
	tx, _ = s.DB.Begin(ctx)
	saveActivity(ctx, tx, a)
	tx.Commit(ctx)
	h, e = (Repository{s}).History(ctx, "IDX:TAIEX", "1", date, "all")
	if e != nil || *h.Items[1].MarketVolume != 4000 || h.Items[1].MarketVolumeSource != "official" {
		t.Fatal(h, e)
	}
	rev := h.Items[1].Revision
	tx, _ = s.DB.Begin(ctx)
	saveActivity(ctx, tx, a)
	tx.Commit(ctx)
	h, e = (Repository{s}).History(ctx, "IDX:TAIEX", "1", date, "all")
	if e != nil || h.Items[1].Revision != rev {
		t.Fatal("replay changed revision", e)
	}
	sample("09:03:00", 100) // outage must not appear as a huge minute volume
	h, e = (Repository{s}).History(ctx, "IDX:TAIEX", "1", date, "all")
	if e != nil || h.Items[len(h.Items)-1].MarketVolume != nil {
		t.Fatal(h, e)
	}
}
func TestActivityBootstrapIdempotentAndNoTPEXJobs(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	s.DB.Exec(ctx, `INSERT INTO market_calendar(date,is_open,source) VALUES('2026-11-11',true,'test')`)
	if e := w.bootstrapActivity(ctx, stamp("2026-11-12", "09:00")); e != nil {
		t.Fatal(e)
	}
	if e := w.bootstrapActivity(ctx, stamp("2026-11-13", "09:00")); e != nil {
		t.Fatal(e)
	}
	if e := w.schedule(ctx, stamp("2026-11-11", "17:40")); e != nil {
		t.Fatal(e)
	}
	var n int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM job_items WHERE dataset='taiex_activity' AND symbol='TAIEX'`).Scan(&n)
	if n != 1 {
		t.Fatal(n)
	}
}

func TestActivityMigrationRestoresOnlyReliableIndexSamples(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	_, e := s.DB.Exec(ctx, `DROP TABLE market_activity;
 DELETE FROM schema_migrations WHERE name='026_market_activity.sql';
 CREATE TABLE activity_test_samples PARTITION OF sampled_minutes FOR VALUES FROM ('2026-11-11') TO ('2026-11-12');
 INSERT INTO sampled_minutes(date,symbol,minute,session,open,high,low,close,volume,first_at,last_at,missing) VALUES
 ('2026-11-11','001','2026-11-11 09:01+08','regular',100,100,100,100,123,'2026-11-11 09:01+08','2026-11-11 09:01:50+08',false),
 ('2026-11-11','101','2026-11-11 09:02+08','regular',100,100,100,100,456,'2026-11-11 09:02+08','2026-11-11 09:02:50+08',true),
 ('2026-11-11','101','2026-11-11 09:03+08','regular',100,100,100,100,0,'2026-11-11 09:03+08','2026-11-11 09:03:50+08',false),
 ('2026-11-11','2330','2026-11-11 09:01+08','regular',100,100,100,100,999,'2026-11-11 09:01+08','2026-11-11 09:01:50+08',false);`)
	if e != nil {
		t.Fatal(e)
	}
	if e = s.Migrate(ctx); e != nil {
		t.Fatal(e)
	}
	if e = s.Migrate(ctx); e != nil {
		t.Fatal(e)
	}
	var n, known int
	var total float64
	e = s.DB.QueryRow(ctx, `SELECT count(*),count(payload->>'market_volume'),sum((payload->>'market_volume')::numeric) FROM market_activity`).Scan(&n, &known, &total)
	if e != nil || n != 3 || known != 2 || total != 123000 {
		t.Fatal(n, known, total, e)
	}
}

func TestActivityConcurrentQueueUsesOneItemPerDate(t *testing.T) {
	s := testStore(t)
	w := Worker{S: s}
	ctx := context.Background()
	a := Task{Product: "TAIEX", Dataset: activityDataset, Start: "2026-11-10", End: "2026-11-10"}
	b := a
	b.Start = "2026-11-11"
	b.End = b.Start
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for _, batch := range []struct {
		key   string
		tasks []Task
	}{{"ascending", []Task{a, b}}, {"descending", []Task{b, a}}} {
		wg.Add(1)
		go func(key string, tasks []Task) {
			defer wg.Done()
			_, e := w.Queue(ctx, key, b.End, tasks, nil)
			errs <- e
		}(batch.key, batch.tasks)
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		if e != nil {
			t.Fatal(e)
		}
	}
	var n int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM job_items WHERE dataset='taiex_activity'`).Scan(&n)
	if n != 2 {
		t.Fatal(n)
	}
}

func TestActivityMigrationConsolidatesOverlappingPendingJobs(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	_, e := s.DB.Exec(ctx, `INSERT INTO jobs(id,kind,state,total,params) VALUES(901,'market_data','waiting',1,'{}'),(902,'market_data','waiting',1,'{}');
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date,state,attempts) VALUES
 (901,'TAIEX','taiex_activity','2026-11-11','2026-11-11','pending',0),
 (902,'TAIEX','taiex_activity','2026-11-11','2026-11-11','pending',0);
 DELETE FROM schema_migrations WHERE name='027_market_activity_dedupe.sql';`)
	if e != nil {
		t.Fatal(e)
	}
	if e = s.Migrate(ctx); e != nil {
		t.Fatal(e)
	}
	var n int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM job_items WHERE dataset='taiex_activity' AND state='pending'`).Scan(&n)
	if n != 1 {
		t.Fatal(n)
	}
	var resolved bool
	s.DB.QueryRow(ctx, `SELECT resolved_at IS NOT NULL FROM jobs WHERE id=902`).Scan(&resolved)
	if !resolved {
		t.Fatal("duplicate not explained")
	}
}
