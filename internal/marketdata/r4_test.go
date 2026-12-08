package marketdata

import (
	"context"
	"encoding/json"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"twstock/internal/r4"
	"twstock/internal/security"
)

// r4History is a deterministic complete history whose last day is
// 2018-01-31, long enough for every window and for a few evaluated days.
func r4History() []r4.Row {
	rnd := rand.New(rand.NewPCG(3, 9))
	var rows []r4.Row
	close, otc := int64(900000), int64(14000)
	long, short := int64(60000), int64(40000)
	for d := Day("2017-01-02"); !d.After(Day("2018-01-31")); d = d.AddDate(0, 0, 1) {
		if d.Weekday() == time.Saturday || d.Weekday() == time.Sunday {
			continue
		}
		r := rnd.NormFloat64() * 0.01
		close += int64(float64(close) * r)
		otc += int64(float64(otc) * r)
		long, short = long+int64(rnd.IntN(2001))-1000, short+int64(rnd.IntN(2001))-1000
		c, o := float64(close)/100, float64(otc)/100
		m, cap := 1300+float64(rnd.IntN(100000))/100000, 260000+float64(rnd.IntN(100))
		l, s, cash := long, short, int64(r*3e11)
		rows = append(rows, r4.Row{Date: d.Format("2006-01-02"), Open: c, High: float64(close+1000) / 100, Low: float64(close-1000) / 100, Close: c,
			LongOI: &l, ShortOI: &s, CashNTD: &cash, MarginYi: &m, MarketCapYi: &cap, OTC: &o})
	}
	return rows
}

type r4Site struct {
	date                  string
	taiex                 [4]float64
	otc                   float64
	buy, sell             int64
	margin                int64 // TodayBalance, NTD
	long, short           int64
	marketCap             float64
	noMargin, noCap, noTX bool
}

func seedR4Site(t *testing.T, ctx context.Context, w *Worker, d r4Site) {
	t.Helper()
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		t.Fatal(e)
	}
	defer tx.Rollback(ctx)
	day := Day(d.date)
	for product, p := range map[string][4]float64{"TAIEX": d.taiex, "TPEX": {d.otc, d.otc + 1, d.otc - 1, d.otc}} {
		o, h, l, c := p[0], p[1], p[2], p[3]
		b := Bar{Product: product, Date: d.date, Session: "day", Start: day.Add(9 * time.Hour), End: day.Add(13*time.Hour + 30*time.Minute),
			Open: &o, High: &h, Low: &l, Close: &c, Source: "official", Missing: []string{}}
		if e = SaveBar(ctx, tx, b, "day"); e != nil {
			t.Fatal(e)
		}
	}
	if _, e = tx.Exec(ctx, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
     ('TaiwanStockTotalInstitutionalInvestors','',$1::date,'0',jsonb_build_object('date',$1::date::text,'name','Foreign_Investor','buy',$2::bigint,'sell',$3::bigint),1),
     ('TaiwanStockTotalInstitutionalInvestors','',$1::date,'1',jsonb_build_object('date',$1::date::text,'name','Foreign_Dealer_Self','buy',5,'sell',1),1)`, d.date, d.buy, d.sell); e != nil {
		t.Fatal(e)
	}
	if !d.noMargin {
		if _, e = tx.Exec(ctx, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
       ('TaiwanStockTotalMarginPurchaseShortSale','',$1::date,'2',jsonb_build_object('date',$1::date::text,'name','MarginPurchaseMoney','TodayBalance',$2::bigint),1)`, d.date, d.margin); e != nil {
			t.Fatal(e)
		}
	}
	if !d.noCap {
		if _, e = tx.Exec(ctx, `INSERT INTO r4_market_caps(date,value_yi,origin) VALUES($1,$2,'twse_home')`, d.date, d.marketCap); e != nil {
			t.Fatal(e)
		}
	}
	if e = tx.Commit(ctx); e != nil {
		t.Fatal(e)
	}
}

func TestR4StepPublishesCompleteDaysInOrder(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	days := []r4Site{
		{date: "2018-02-01", taiex: [4]float64{11100, 11150.5, 11050.25, 11120.75}, otc: 140.12, buy: 300_000_000_123, sell: 280_000_000_000,
			margin: 427_640_528_000, long: 61000, short: 39000, marketCap: 1274763.57},
		{date: "2018-02-02", taiex: [4]float64{11000, 11010, 10800, 10820.5}, otc: 138.5, buy: 1, sell: 2, margin: 427_000_000_000,
			long: 61500, short: 41000, marketCap: 1260000.01, noMargin: true},
		{date: "2018-02-05", taiex: [4]float64{10800, 10900, 10700, 10850}, otc: 139, buy: 5, sell: 3, margin: 428_000_000_000,
			long: 61600, short: 40500, marketCap: 1265000},
	}
	tx := map[string][2]int64{}
	var requests []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		requests = append(requests, q.Get("dataset")+":"+q.Get("start_date"))
		var data []map[string]any
		if q.Get("dataset") == "TaiwanFuturesInstitutionalInvestors" {
			if v, ok := tx[q.Get("start_date")]; ok {
				for name, k := range map[string]int64{"自營商": 1, "投信": 2, "外資": 0} {
					data = append(data, map[string]any{"date": q.Get("start_date"), "futures_id": "TX", "institutional_investors": name,
						"long_open_interest_balance_volume": v[0] + k, "short_open_interest_balance_volume": v[1] + k})
				}
			}
		}
		json.NewEncoder(w).Encode(map[string]any{"status": 200, "msg": "success", "data": data})
	}))
	defer srv.Close()
	t.Setenv("FINMIND_BASE_URL", srv.URL+"/api/v4/data")
	v, e := security.OpenVault(filepath.Join(t.TempDir(), "key"))
	if e != nil {
		t.Fatal(e)
	}
	enc, _ := v.Encrypt("test-token")
	if _, e = s.DB.Exec(ctx, `UPDATE providers SET enabled=true,sponsor_verified=true,encrypted_token=$1,requests_per_hour=6000,official_limit=6000`, enc); e != nil {
		t.Fatal(e)
	}
	w := &Worker{S: s, Vault: v}
	w.r4.capAt = time.Now().Add(time.Hour) // no homepage requests in this test
	for d := Day("2018-01-29"); !d.After(Day("2018-02-09")); d = d.AddDate(0, 0, 1) {
		open := d.Weekday() != time.Saturday && d.Weekday() != time.Sunday
		s.DB.Exec(ctx, `INSERT INTO market_calendar(date,is_open,source) VALUES($1,$2,'fixture')`, d.Format("2006-01-02"), open)
	}
	repo := r4.Repo{DB: s.DB}
	// Nothing happens before the history is imported.
	if e = w.R4Step(ctx, Day("2018-02-05").Add(23*time.Hour)); e != nil {
		t.Fatal(e)
	}
	history := r4History()
	for _, row := range history {
		if _, e = s.DB.Exec(ctx, `INSERT INTO r4_inputs(date,row,origin) VALUES($1,$2,'handoff')`, row.Date, row); e != nil {
			t.Fatal(e)
		}
	}
	for _, d := range days {
		seedR4Site(t, ctx, w, d)
		tx[d.date] = [2]int64{d.long, d.short}
	}

	// Before the close nothing is looked for.
	if e = w.R4Step(ctx, Day("2018-02-01").Add(10*time.Hour)); e != nil {
		t.Fatal(e)
	}
	var n int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM r4_daily`).Scan(&n)
	if want := countFrom(history, r4.EvaluationStart); n != want {
		t.Fatalf("the stale readings were not published first: %d of %d", n, want)
	}
	if len(requests) != 0 {
		t.Fatalf("asked FinMind before the close: %v", requests)
	}

	// 2/1 is complete, 2/2 lacks the margin balance (also at FinMind), so 2/5 waits behind it.
	// 2/2 is three days old by then: it is tried again every two hours.
	now := Day("2018-02-05").Add(23 * time.Hour)
	if e = w.R4Step(ctx, now); e != nil {
		t.Fatal(e)
	}
	var row r4.Row
	if e = s.DB.QueryRow(ctx, `SELECT row FROM r4_inputs WHERE date='2018-02-01'`).Scan(&row); e != nil {
		t.Fatal(e)
	}
	want := r4.Row{Date: "2018-02-01", Open: 11100, High: 11150.5, Low: 11050.25, Close: 11120.75,
		LongOI: ptrTo(int64(61000)), ShortOI: ptrTo(int64(39000)), CashNTD: ptrTo(int64(20_000_000_123)),
		MarginYi: ptrTo(4276.40528), MarketCapYi: ptrTo(1274763.57), OTC: ptrTo(140.12)}
	if !reflect.DeepEqual(row, want) {
		got, _ := json.Marshal(row)
		exp, _ := json.Marshal(want)
		t.Fatalf("assembled inputs\n%s\nwant\n%s", got, exp)
	}
	var missing []string
	var reason string
	var next time.Time
	if e = s.DB.QueryRow(ctx, `SELECT missing,reason,next_attempt FROM r4_runs WHERE date='2018-02-02'`).Scan(&missing, &reason, &next); e != nil {
		t.Fatal(e)
	}
	if !reflect.DeepEqual(missing, []string{R4MissingMargin}) || !next.Equal(now.Add(2*time.Hour)) {
		t.Fatalf("2/2 waits for %v until %v (%s)", missing, next, reason)
	}
	for _, d := range []string{"2018-02-02", "2018-02-05"} {
		var exists bool
		s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM r4_daily WHERE date=$1) OR EXISTS(SELECT 1 FROM r4_inputs WHERE date=$1)`, d).Scan(&exists)
		if exists {
			t.Fatalf("%s was published while an earlier day waits", d)
		}
	}
	if !strings.Contains(strings.Join(requests, " "), "TaiwanStockTotalMarginPurchaseShortSale:2018-02-02") {
		t.Fatalf("the missing margin was not asked of FinMind: %v", requests)
	}

	// The retry is not due yet.
	before := len(requests)
	if e = w.R4Step(ctx, now.Add(time.Minute)); e != nil || len(requests) != before {
		t.Fatalf("retried before it was due: %v %v", e, requests[before:])
	}

	// Once the margin arrives, 2/2 and 2/5 are published and nothing waits.
	if _, e = s.DB.Exec(ctx, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
     ('TaiwanStockTotalMarginPurchaseShortSale','','2018-02-02','2',jsonb_build_object('name','MarginPurchaseMoney','TodayBalance',427000000000),1)`); e != nil {
		t.Fatal(e)
	}
	if e = w.R4Step(ctx, now.Add(2*time.Hour+time.Minute)); e != nil {
		t.Fatal(e)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM r4_runs`).Scan(&n)
	last, _ := repo.LastInputDate(ctx)
	if n != 0 || last != "2018-02-05" {
		t.Fatalf("runs %d, last %s", n, last)
	}
	// The stored reading is the engine's reading of the stored inputs.
	inputs, _ := repo.Inputs(ctx)
	res, e := r4.Compute(inputs)
	if e != nil {
		t.Fatal(e)
	}
	expected, _ := res.Payload("2018-02-05", nil)
	var stored map[string]any
	s.DB.QueryRow(ctx, `SELECT payload FROM r4_daily WHERE date='2018-02-05'`).Scan(&stored)
	b, _ := json.Marshal(expected)
	var exp map[string]any
	json.Unmarshal(b, &exp)
	if !reflect.DeepEqual(stored, exp) {
		t.Fatal("stored reading differs from the engine's")
	}

	// An engine change recalculates every reading.
	s.DB.Exec(ctx, `UPDATE r4_daily SET engine='old' WHERE date='2018-01-15'`)
	if stale, _ := repo.Stale(ctx); !stale {
		t.Fatal("an old engine's reading is not stale")
	}
	if e = w.R4Step(ctx, now.Add(2*time.Hour+2*time.Minute)); e != nil {
		t.Fatal(e)
	}
	if stale, _ := repo.Stale(ctx); stale {
		t.Fatal("stale readings were not recalculated")
	}
}

func TestR4MarketCapKeepsTheValueUsed(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	repo := r4.Repo{DB: s.DB}
	if ok, e := repo.SaveMarketCap(ctx, "2026-12-07", 1274763.57, "twse_home", "2026-12-07", "x"); !ok || e != nil {
		t.Fatal(ok, e)
	}
	// Not yet used: a later homepage value replaces it.
	if ok, e := repo.SaveMarketCap(ctx, "2026-12-07", 1274763.58, "twse_home", "2026-12-08", "y"); !ok || e != nil {
		t.Fatal(ok, e)
	}
	row := r4.Row{Date: "2026-12-07"}
	if _, e := s.DB.Exec(ctx, `INSERT INTO r4_inputs(date,row,origin) VALUES('2026-12-07',$1,'site')`, row); e != nil {
		t.Fatal(e)
	}
	// Used by a reading: kept, and the difference is reported.
	if ok, e := repo.SaveMarketCap(ctx, "2026-12-07", 1274763.59, "twse_home", "2026-12-09", "z"); ok || e != nil {
		t.Fatal(ok, e)
	}
	v, _ := repo.MarketCap(ctx, "2026-12-07")
	if v == nil || *v != 1274763.58 {
		t.Fatalf("value %v", v)
	}
}

func countFrom(rows []r4.Row, from string) int {
	n := 0
	for _, r := range rows {
		if r.Date >= from {
			n++
		}
	}
	return n
}

func ptrTo[T any](v T) *T { return &v }
