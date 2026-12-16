package jobs

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
	"twstock/internal/provider"
	"twstock/internal/realtime"
)

func TestDatasetPriorityAndSharedBudget(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	backfill, err := QueueDatasets(ctx, s, Params{Start: "2021-01-01", End: "2025-01-02", Datasets: []string{"TaiwanStockPER"}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	all, e := QueueDatasets(ctx, s, Params{Start: "2025-01-01", End: "2025-01-02", Datasets: []string{"TaiwanStockPER"}}, nil)
	if e != nil {
		t.Fatal(e)
	}
	target, e := QueueDatasets(ctx, s, Params{Start: "2025-01-01", End: "2025-01-02", Datasets: []string{"TaiwanStockPER"}, Symbols: []string{"2330"}}, nil)
	if e != nil {
		t.Fatal(e)
	}
	j, e := w.claim(ctx)
	if e != nil || j.ID != target {
		t.Fatal("targeted job priority", j.ID, e)
	}
	j, e = w.claim(ctx)
	if e != nil || j.ID != all {
		t.Fatal("null symbols must be claimable", j.ID, e)
	}
	j, e = w.claim(ctx)
	if e != nil || j.ID != backfill {
		t.Fatal("recent global updates must precede historical backfill", j.ID, e)
	}
	_, e = s.DB.Exec(ctx, `UPDATE providers SET enabled=true,sponsor_verified=true,requests_per_hour=6000,official_limit=6000; INSERT INTO provider_usage(id,minute,background) VALUES('finmind',date_trunc('minute',now())-interval '30 minutes',5300)`)
	if e != nil {
		t.Fatal(e)
	}
	var pe *provider.Error
	if e = provider.WaitBudget(ctx, s, false); !errors.As(e, &pe) || !pe.QuotaWait() {
		t.Fatal("background consumed realtime reserve", e)
	}
	if e = provider.WaitBudget(ctx, s, true); e != nil {
		t.Fatal("realtime reserve unavailable", e)
	}
	provider.BlockBudget(ctx, s, time.Minute)
	if e = provider.WaitBudget(ctx, s, true); !errors.As(e, &pe) || !pe.QuotaWait() {
		t.Fatal("upstream pause ignored", e)
	}
}

func TestHistoryBatchPublicationDates(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	p := Params{Start: "2026-09-01", End: "2026-10-04", Datasets: []string{"TaiwanStockWeekPrice", "TaiwanStockMonthPrice", "TaiwanStockFinancialStatements", "TaiwanStockMonthRevenue"}}
	id, err := QueueDatasets(ctx, s, p, nil)
	if err != nil {
		t.Fatal(err)
	}
	s.DB.Exec(ctx, "UPDATE jobs SET state='running' WHERE id=$1", id)
	if err = w.prepareDatasets(ctx, job{ID: id, Params: p}); err != nil {
		t.Fatal(err)
	}
	for dataset, want := range map[string]int{"TaiwanStockWeekPrice": 5, "TaiwanStockMonthPrice": 2, "TaiwanStockFinancialStatements": 2, "TaiwanStockMonthRevenue": 34} {
		var count, symbols int
		if err = s.DB.QueryRow(ctx, `SELECT count(*),count(*) FILTER(WHERE symbol<>'') FROM job_items WHERE job_id=$1 AND dataset=$2`, id, dataset).Scan(&count, &symbols); err != nil || count != want || symbols != 0 {
			t.Fatalf("%s: count=%d expected=%d individual symbols=%d error=%v", dataset, count, want, symbols, err)
		}
	}
	// Sunday publications remain eligible; financial periods use quarter-end dates.
	var n int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM job_items WHERE job_id=$1 AND dataset='TaiwanStockMonthRevenue' AND start_date='2026-10-04'`, id).Scan(&n)
	if n != 1 {
		t.Fatal("non-trading publication date excluded")
	}
	for ds, date := range map[string]string{"TaiwanStockWeekPrice": "2026-08-31", "TaiwanStockFinancialStatements": "2026-06-30"} {
		s.DB.QueryRow(ctx, `SELECT count(*) FROM job_items WHERE job_id=$1 AND dataset=$2 AND start_date=$3`, id, ds, date).Scan(&n)
		if n != 1 {
			t.Fatal("leading period was skipped", ds, date)
		}
	}
}

func TestSponsorStorageAndCollector(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	if _, e := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('0050','ETF','twse','etf'),('2330','stock','twse','stock'),('7777','emerging','emerging','stock')`); e != nil {
		t.Fatal(e)
	}
	date := "2026-11-04"
	now, _ := realtime.ParseTime(date + " 09:00:10")
	c := realtime.Collector{S: s}
	rows := []map[string]any{{"stock_id": "0050", "date": date + " 09:00:09", "close": 100., "high": 999., "low": 1., "total_volume": 10.}}
	if _, e := c.Save(ctx, rows, now); e != nil {
		t.Fatal(e)
	}
	rows[0]["close"] = 102.
	rows[0]["date"] = date + " 09:00:19"
	rows[0]["total_volume"] = 12.
	if _, e := c.Save(ctx, rows, now.Add(10*time.Second)); e != nil {
		t.Fatal(e)
	}
	var o, h, l, close float64
	var volume *int64
	if e := s.DB.QueryRow(ctx, `SELECT open,high,low,close,volume FROM sampled_minutes WHERE symbol='0050'`).Scan(&o, &h, &l, &close, &volume); e != nil {
		t.Fatal(e)
	}
	// The day's first snapshot falls in the opening minute, so its cumulative
	// 10 lots and the next 2 are that minute's volume.
	if o != 100 || h != 102 || l != 100 || close != 102 || volume == nil || *volume != 12000 {
		t.Fatalf("sampled extrema/opening volume: %v %v %v %v %v", o, h, l, close, volume)
	}
	// A replay and an older snapshot must not add another observation.
	if _, e := c.Save(ctx, rows, now.Add(10*time.Second)); e != nil {
		t.Fatal(e)
	}
	var observations int
	s.DB.QueryRow(ctx, "SELECT observations FROM sampled_minutes WHERE symbol='0050'").Scan(&observations)
	if observations != 2 {
		t.Fatal(observations)
	}
	d, _ := provider.Lookup("TaiwanStockKBar")
	official := []map[string]any{{"date": date, "stock_id": "0050", "minute": "09:00:00", "open": 99., "high": 105., "low": 98., "close": 104., "volume": 15.}}
	for i := 0; i < 2; i++ {
		if e := w.saveExtended(ctx, d, "0050", date, official); e != nil {
			t.Fatal(e)
		}
	}
	var count int
	s.DB.QueryRow(ctx, "SELECT count(*) FROM official_minutes WHERE symbol='0050'").Scan(&count)
	if count != 1 {
		t.Fatal("replay duplicated minutes")
	}
	var qty int64
	s.DB.QueryRow(ctx, "SELECT volume FROM official_minutes WHERE symbol='0050'").Scan(&qty)
	if qty != 15000 {
		t.Fatal("lots not converted", qty)
	}
	s.DB.QueryRow(ctx, "SELECT count(*) FROM sampled_minutes WHERE symbol='0050'").Scan(&count)
	if count != 1 {
		t.Fatal("official correction destroyed sampled audit")
	}
	// Before 2330's first trade its snapshot shows the previous close (2000)
	// with no volume; the first trade at 1980 restarts the minute.
	pre := []map[string]any{{"stock_id": "2330", "date": date + " 09:00:05", "close": 2000., "total_volume": 0.}}
	if _, e := c.Save(ctx, pre, now); e != nil {
		t.Fatal(e)
	}
	pre[0]["close"], pre[0]["date"], pre[0]["total_volume"] = 1980., date+" 09:00:15", 3000.
	if _, e := c.Save(ctx, pre, now.Add(10*time.Second)); e != nil {
		t.Fatal(e)
	}
	pre[0]["close"], pre[0]["date"], pre[0]["total_volume"] = 1985., date+" 09:00:25", 3500.
	if _, e := c.Save(ctx, pre, now.Add(20*time.Second)); e != nil {
		t.Fatal(e)
	}
	if e := s.DB.QueryRow(ctx, `SELECT open,high,low,close,volume FROM sampled_minutes WHERE symbol='2330'`).Scan(&o, &h, &l, &close, &volume); e != nil {
		t.Fatal(e)
	}
	if o != 1980 || h != 1985 || l != 1980 || close != 1985 || volume == nil || *volume != 3500000 {
		t.Fatalf("the previous close stayed in the minute: %v %v %v %v %v", o, h, l, close, volume)
	}
	tick, _ := provider.Lookup("TaiwanStockPriceTick")
	trade := map[string]any{"stock_id": "0050", "date": date, "Time": "09:00:00", "deal_price": 100., "volume": 1.}
	if e := w.saveExtended(ctx, tick, "0050", date, []map[string]any{trade, trade}); e != nil {
		t.Fatal(e)
	}
	s.DB.QueryRow(ctx, "SELECT count(*) FROM dataset_records WHERE dataset='TaiwanStockPriceTick'").Scan(&count)
	if count != 2 {
		t.Fatal("identical trades lost")
	}
	branch, _ := provider.Lookup("TaiwanStockTradingDailyReportSecIdAgg")
	for _, id := range []string{"9A00", "9a00", "9A00"} {
		if e := w.saveExtended(ctx, branch, "0050", date, []map[string]any{{"date": date, "stock_id": "0050", "securities_trader_id": id, "buy_volume": 10.}}); e != nil {
			t.Fatal(e)
		}
	}
	s.DB.QueryRow(ctx, "SELECT count(*) FROM dataset_records WHERE dataset='TaiwanStockTradingDailyReportSecIdAgg'").Scan(&count)
	if count != 2 {
		t.Fatal("branch refresh erased another case-sensitive branch", count)
	}
	directory, _ := provider.Lookup("TaiwanSecuritiesTraderInfo")
	if e := w.saveExtended(ctx, directory, "", date, []map[string]any{{"date": "0000-00-00", "securities_trader_id": "9a00"}}); e != nil {
		t.Fatal("directory registration date must not stop imports", e)
	}
	p := Params{Start: date, End: date, Symbols: []string{"0050"}, Datasets: []string{"TaiwanStockKBar"}}
	id, e := QueueDatasets(ctx, s, p, nil)
	if e != nil {
		t.Fatal(e)
	}
	again, e := QueueDatasets(ctx, s, p, nil)
	if e != nil || again != id {
		t.Fatal("duplicate job", id, again, e)
	}
	if e = c.Cleanup(ctx, now.AddDate(0, 0, 92)); e != nil {
		t.Fatal(e)
	}
	s.DB.QueryRow(ctx, "SELECT count(*) FROM sampled_minutes").Scan(&count)
	if count != 0 {
		t.Fatal("retention failed")
	}
	s.DB.QueryRow(ctx, "SELECT count(*) FROM official_minutes").Scan(&count)
	if count != 1 {
		t.Fatal("official history removed")
	}
}

// An event dataset asks once per symbol for the whole range; a daily dataset
// still asks by quarter.
func TestEventDatasetsAskOncePerSymbol(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock') ON CONFLICT DO NOTHING`); err != nil {
		t.Fatal(err)
	}
	p := Params{Start: "1990-01-01", End: "2021-12-21", Symbols: []string{"2330"}, Datasets: []string{"TaiwanStockDividend", "TaiwanStockDividendResult", "TaiwanStockShareholding"}}
	id, err := QueueDatasets(ctx, s, p, nil)
	if err != nil {
		t.Fatal(err)
	}
	s.DB.Exec(ctx, "UPDATE jobs SET state='running' WHERE id=$1", id)
	if err = w.prepareDatasets(ctx, job{ID: id, Params: p}); err != nil {
		t.Fatal(err)
	}
	// Each starts on the dataset's first date (TaiwanStockDividend: 2005-05-01).
	for dataset, first := range map[string]string{"TaiwanStockDividend": "2005-05-01", "TaiwanStockDividendResult": ""} {
		var count int
		var start, end string
		if err = s.DB.QueryRow(ctx, `SELECT count(*),min(start_date)::text,max(end_date)::text FROM job_items WHERE job_id=$1 AND dataset=$2 AND symbol='2330'`,
			id, dataset).Scan(&count, &start, &end); err != nil || count != 1 || first != "" && start != first || end != "2021-12-21" {
			t.Fatalf("%s: %d items %s..%s, want one from %s (%v)", dataset, count, start, end, first, err)
		}
	}
	var quarters int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM job_items WHERE job_id=$1 AND dataset='TaiwanStockShareholding'`, id).Scan(&quarters)
	if quarters < 4 {
		t.Fatalf("shareholding asked in %d windows, want quarterly windows", quarters)
	}
}

// The institutional history backfill asks for a stock's year at a time, and
// the dealers' single line before 2014-12 ("Dealer") is saved as their trading.
func TestInstitutionalHistoryBackfill(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock') ON CONFLICT DO NOTHING`); err != nil {
		t.Fatal(err)
	}
	p := Params{Purpose: InstitutionalHistoryPurpose, Start: "2012-05-01", End: "2014-07-31", Datasets: []string{"TaiwanStockInstitutionalInvestorsBuySell"}, Symbols: []string{"2330"}}
	id, err := QueueDatasets(ctx, s, p, nil)
	if err != nil {
		t.Fatal(err)
	}
	s.DB.Exec(ctx, "UPDATE jobs SET state='running' WHERE id=$1", id)
	if err = w.prepareDatasets(ctx, job{ID: id, Params: p}); err != nil {
		t.Fatal(err)
	}
	rows, err := s.DB.Query(ctx, `SELECT start_date::text||'～'||end_date::text FROM job_items WHERE job_id=$1 ORDER BY start_date`, id)
	if err != nil {
		t.Fatal(err)
	}
	var spans []string
	for rows.Next() {
		var span string
		rows.Scan(&span)
		spans = append(spans, span)
	}
	rows.Close()
	if want := []string{"2012-05-01～2012-07-31", "2012-08-01～2013-07-31", "2013-08-01～2014-07-31"}; strings.Join(spans, " ") != strings.Join(want, " ") {
		t.Fatal("windows", spans)
	}
	day := []map[string]any{{"date": "2013-03-01", "name": "Foreign_Investor", "buy": 3000., "sell": 1000.},
		{"date": "2013-03-01", "name": "Investment_Trust", "buy": 200., "sell": 0.}, {"date": "2013-03-01", "name": "Dealer", "buy": 5000., "sell": 7000.}}
	if err = w.saveDataset(ctx, "2330", "institutions", day); err != nil {
		t.Fatal(err)
	}
	var buy, sell *int64
	s.DB.QueryRow(ctx, `SELECT dealer_buy,dealer_sell FROM institutional WHERE symbol='2330' AND date='2013-03-01'`).Scan(&buy, &sell)
	if buy == nil || sell == nil || *buy != 5000 || *sell != 7000 {
		t.Fatal("dealer before 2014-12", buy, sell)
	}
}
