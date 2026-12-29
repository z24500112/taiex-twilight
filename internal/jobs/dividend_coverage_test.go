package jobs

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestScheduleDividendCoverage(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	sql := func(q string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, q, args...); err != nil {
			t.Fatal(err)
		}
	}
	sql(`INSERT INTO instruments(symbol,name,market,kind,delisted_on) VALUES('9701','never asked','twse','stock',NULL),('9702','asked to the last day','tpex','stock',NULL),
 ('9703','asked ahead','twse','stock',NULL),('9704','emerging','emerging','stock',NULL),('9705','delisted','twse','stock','2026-10-05'),('9706','fund','twse','etf',NULL),('9707','no price','twse','stock',NULL),('9708','asked in vain','twse','stock',NULL)`)
	sql(`INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision)
 SELECT i.symbol,d,100,101,99,100,1000,100000,i.market,'fixture',1 FROM instruments i,unnest(ARRAY['2026-10-02','2026-10-06']::date[]) d WHERE i.symbol LIKE '970_' AND i.symbol<>'9707'`)
	sql(`INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status) VALUES('9702','TaiwanStockDividend','2021-12-14','2026-10-06','finmind','no_data'),
 ('9703','TaiwanStockDividend','2026-09-01','2026-10-13','finmind','fetched'),('9708','TaiwanStockDividend','2026-09-01','2026-10-13','finmind','error'),('','TaiwanStockDividend','2026-10-01','2026-10-31','finmind','fetched')`)
	taipei, _ := time.LoadLocation("Asia/Taipei")
	queued := func(at time.Time) (count int, symbols, start, end string) {
		t.Helper()
		if err := w.scheduleDividendCoverage(ctx, at); err != nil {
			t.Fatal(err)
		}
		if err := s.DB.QueryRow(ctx, `SELECT count(*),COALESCE(max((SELECT string_agg(v,',') FROM jsonb_array_elements_text(params->'symbols') v)),''),COALESCE(max(params->>'start'),''),COALESCE(max(params->>'end'),'')
 FROM jobs WHERE params->>'purpose'='dividend-coverage' AND state='queued'`).Scan(&count, &symbols, &start, &end); err != nil {
			t.Fatal(err)
		}
		return
	}
	// The evening's releases come first.
	if n, _, _, _ := queued(time.Date(2026, 10, 6, 21, 59, 0, 0, taipei)); n != 0 {
		t.Fatal("asked before the releases were read", n)
	}
	n, symbols, start, end := queued(time.Date(2026, 10, 6, 22, 0, 0, 0, taipei))
	if n != 1 || symbols != "9701,9702,9706,9708" || start != "2026-09-06" || end != "2026-10-16" {
		t.Fatal(n, symbols, start, end)
	}
	if n, _, _, _ = queued(time.Date(2026, 10, 7, 2, 0, 0, 0, taipei)); n != 1 {
		t.Fatal("queued twice in a night", n)
	}
	// Neither after a restart in the same night.
	w.dividendNight = ""
	if n, _, _, _ = queued(time.Date(2026, 10, 7, 3, 0, 0, 0, taipei)); n != 1 {
		t.Fatal("queued twice in a night", n)
	}
	// One request a stock, for the whole span.
	picked, err := w.claim(ctx)
	if err != nil || picked.Params.Purpose != dividendCoveragePurpose {
		t.Fatal(picked, err)
	}
	if err = w.prepareDatasets(ctx, picked); err != nil {
		t.Fatal(err)
	}
	var items string
	if err = s.DB.QueryRow(ctx, `SELECT string_agg(symbol||' '||start_date||' '||end_date,',' ORDER BY symbol) FROM job_items WHERE job_id=$1`, picked.ID).Scan(&items); err != nil {
		t.Fatal(err)
	}
	if strings.Count(items, ",") != 3 || !strings.HasPrefix(items, "9701 2026-09-06 2026-10-16,") {
		t.Fatal(items)
	}
	// Asked, the stock rests until its days run short; what failed is asked again.
	sql(`UPDATE jobs SET state='completed_with_errors',created_at='2026-10-06 22:00+08' WHERE id=$1`, picked.ID)
	sql(`INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status) SELECT v,'TaiwanStockDividend','2026-09-06','2026-10-16','finmind','no_data' FROM unnest(ARRAY['9701','9702','9706']) v`)
	if n, symbols, _, _ = queued(time.Date(2026, 10, 7, 22, 0, 0, 0, taipei)); n != 1 || symbols != "9708" {
		t.Fatal(n, symbols)
	}
}
