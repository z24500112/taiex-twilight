package jobs

import (
	"context"
	"testing"
	"time"

	"twstock/internal/provider"
)

// A 本益比 the source left out is taken from the exchange's list; a day the
// list has not the stock is kept as one without. Stocks not agreed to are not
// asked about, and a list that is not whole tells nothing.
func TestValuationCheck(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO instruments(symbol,name,market,kind) SELECT s,s,'tpex','stock' FROM unnest(ARRAY['3718','4442','5000','5001']) s;
 INSERT INTO prices(symbol,date,close,volume,market,source,revision) SELECT symbol,d::date,10,5000,'tpex','test',1 FROM instruments,unnest(ARRAY['2024-01-02','2024-01-03','2024-01-04','2024-01-05']) d WHERE symbol<>'3718' OR d>'2024-01-02';
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockPER',symbol,date,'0','{"PER":9}',1 FROM prices WHERE symbol='5000' OR symbol='4442' AND date='2024-01-04';
 INSERT INTO dataset_schedule_runs(dataset,target_date,due_at,state) VALUES('TaiwanStockPER','2024-01-04',now(),'completed'),('TaiwanStockPER','2024-01-05',now(),'scheduled')`)
	read, moved, whole, twse := valuationList, valuationMoved, true, map[string]bool{"1101": true}
	defer func() { valuationList, valuationMoved = read, moved }()
	valuationMoved = func(context.Context, *provider.Official, time.Time) (map[string]bool, error) { return twse, nil }
	valuationList = func(_ context.Context, _ *provider.Official, day time.Time) (map[string]provider.Valuation, bool, error) {
		out := map[string]provider.Valuation{"5001": {PER: 1}}
		if whole {
			out["5000"] = provider.Valuation{PER: 9}
		}
		if day.Day() == 3 || day.Day() == 4 {
			out["4442"] = provider.Valuation{PER: 13.38, PBR: 1.35, Yield: 0.5}
		}
		return out, true, nil
	}
	run := func(count int, start, end, want string) {
		t.Helper()
		for range 2 {
			if err := w.scheduleValuationCheck(ctx); err != nil {
				t.Fatal(err)
			}
		}
		var n int
		var id int64
		var from, to, state string
		if err := s.DB.QueryRow(ctx, `SELECT count(*) OVER (),id,params->>'start',params->>'end' FROM jobs WHERE params->>'purpose'='valuation-check' ORDER BY id DESC LIMIT 1`).Scan(&n, &id, &from, &to); err != nil || n != count || from != start || to != end {
			t.Fatal(err, n, from, to)
		}
		for range 30 {
			exec(`UPDATE jobs SET state='running' WHERE id=$1`, id)
			var prepared bool
			s.DB.QueryRow(ctx, `SELECT COALESCE((checkpoint->>'prepared')::boolean,false) FROM jobs WHERE id=$1`, id).Scan(&prepared)
			w.valuationCheckStep(ctx, job{ID: id, Kind: "official", Prepared: prepared, Params: Params{Purpose: ValuationCheckPurpose, Start: from, End: to}})
			if s.DB.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, id).Scan(&state); state == "completed" || state == "completed_with_errors" {
				break
			}
		}
		if state != want {
			t.Fatal(state)
		}
	}
	have := func() (filled, none string) {
		s.DB.QueryRow(ctx, `SELECT COALESCE(string_agg(symbol||' '||date||' '||(payload->>'PER')||' '||(payload->>'PBR')||' '||(payload->>'dividend_yield'),'; ' ORDER BY date,symbol),'') FROM dataset_records WHERE record_key='tpex'`).Scan(&filled)
		s.DB.QueryRow(ctx, `SELECT COALESCE(string_agg(symbol||' '||date,'; ' ORDER BY date,symbol),'') FROM valuation_unpublished`).Scan(&none)
		return
	}
	whole = false
	run(1, "2024-01-02", "2024-01-04", "completed_with_errors")
	if filled, none := have(); filled != "4442 2024-01-03 13.38 1.35 0.5" || none != "" {
		t.Fatal(filled, none)
	}
	exec(`UPDATE jobs SET updated_at=now()-interval '2 hours'`)
	whole = true
	run(2, "2024-01-02", "2024-01-04", "completed")
	if filled, none := have(); filled != "4442 2024-01-03 13.38 1.35 0.5" || none != "4442 2024-01-02; 3718 2024-01-03; 3718 2024-01-04" {
		t.Fatal(filled, none)
	}
	// Nothing left, until the next day's figures are in.
	exec(`UPDATE jobs SET updated_at=now()-interval '2 hours'`)
	if err := w.scheduleValuationCheck(ctx); err != nil {
		t.Fatal(err)
	}
	var n int
	if s.DB.QueryRow(ctx, `SELECT count(*) FROM jobs WHERE params->>'purpose'='valuation-check'`).Scan(&n); n != 2 {
		t.Fatal(n)
	}
	// 5000 is on 證交所's list by now: 櫃買中心's is whole without it.
	exec(`UPDATE dataset_schedule_runs SET state='completed'`)
	whole, twse = false, map[string]bool{"1101": true, "5000": true}
	run(3, "2024-01-05", "2024-01-05", "completed")
	if _, none := have(); none != "4442 2024-01-02; 3718 2024-01-03; 3718 2024-01-04; 3718 2024-01-05; 4442 2024-01-05" {
		t.Fatal(none)
	}
}
