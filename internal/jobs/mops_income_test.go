package jobs

import (
	"context"
	"fmt"
	"os"
	"slices"
	"testing"

	"github.com/jackc/pgx/v5"

	"twstock/internal/provider"
)

// The scheduled import reads only quarters whose provider statements are on
// the site and that lack a MOPS income statement, then stores each page.
func TestMOPSIncomeJobReadsFiledQuarters(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	page, err := os.ReadFile("../provider/testdata/mops-t164sb01-2454-2024Q3.html")
	if err != nil {
		t.Fatal(err)
	}
	var asked []string
	withoutMOPSRequests(t)
	mopsStatementPage = func(_ context.Context, _ *provider.Official, symbol string, year, season int) ([]byte, error) {
		asked = append(asked, symbol)
		if season != 3 || year != 2024 {
			return []byte("<html></html>"), nil
		}
		return page, nil
	}
	_, err = s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2454','聯發科','twse','stock'),('0050','元大台灣50','twse','etf');
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockFinancialStatements',s,d,'Revenue','{"type":"Revenue","value":1}',1
		FROM unnest(ARRAY['2454','0050']) s CROSS JOIN unnest(ARRAY[date '2024-06-30',date '2024-09-30',date '2024-12-31']) d;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		VALUES('MOPSIncomeStatement','2454','2024-06-30','6300/3','{"type":"6300","months":3,"value":1}',1)`)
	if err != nil {
		t.Fatal(err)
	}
	var id int64
	if err = s.DB.QueryRow(ctx, `INSERT INTO jobs(kind,params,state) VALUES('mops-income',$1,'running') RETURNING id`,
		marshal(Params{Purpose: "mops-income", Start: MOPSIncomeStart, End: "2024-12-31"})).Scan(&id); err != nil {
		t.Fatal(err)
	}
	j := job{ID: id, Kind: "mops-income", Params: Params{Start: MOPSIncomeStart, End: "2024-12-31"}}
	if err = w.mopsIncomeStep(ctx, j); err != nil {
		t.Fatal(err)
	}
	var items int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM job_items WHERE job_id=$1`, id).Scan(&items)
	if items != 2 {
		t.Fatalf("queued %d items, want the stock's 2024 Q3 and Q4", items)
	}
	j.Prepared = true
	// A worker restarted while it read Q3: the item was left running.
	if _, err = s.DB.Exec(ctx, `UPDATE job_items SET state='running',attempts=1 WHERE job_id=$1 AND start_date='2024-09-30'`, id); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		s.DB.Exec(ctx, "UPDATE jobs SET state='running' WHERE id=$1", id)
		if err = w.mopsIncomeStep(ctx, j); err != nil {
			t.Fatal(err)
		}
	}
	var rd float64
	if err = s.DB.QueryRow(ctx, `SELECT (payload->>'value')::float8 FROM dataset_records WHERE dataset='MOPSIncomeStatement'
		AND symbol='2454' AND date='2024-09-30' AND record_key='6300/3'`).Scan(&rd); err != nil || rd != 33260937000 {
		t.Fatalf("2024 Q3 R&D %v, %v", rd, err)
	}
	var noData, state string
	s.DB.QueryRow(ctx, `SELECT state FROM job_items WHERE job_id=$1 AND start_date='2024-12-31'`, id).Scan(&noData)
	s.DB.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, id).Scan(&state)
	if noData != "no_data" || len(asked) != 2 || state != "completed" {
		t.Fatalf("Q4 %s, asked %v, job %s", noData, asked, state)
	}
	// A quarter whose page was empty waits a week before it is queued again.
	if _, err = s.DB.Exec(ctx, `INSERT INTO jobs(kind,params,state) VALUES('mops-income',$1,'running')`,
		marshal(Params{Start: MOPSIncomeStart, End: "2024-12-31"})); err != nil {
		t.Fatal(err)
	}
	var again int64
	s.DB.QueryRow(ctx, `SELECT max(id) FROM jobs`).Scan(&again)
	if err = w.mopsIncomeStep(ctx, job{ID: again, Kind: "mops-income", Params: Params{Start: MOPSIncomeStart, End: "2024-12-31"}}); err != nil {
		t.Fatal(err)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM job_items WHERE job_id=$1`, again).Scan(&items)
	if items != 0 {
		t.Fatalf("requeued %d items", items)
	}
}

// The nightly import keeps the preference share capital of the pages it reads,
// and the backfill reads only the quarters that lack it.
func TestMOPSPreferredCapitalIsKept(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	pages := map[string][]byte{}
	for symbol, name := range map[string]string{"2454": "2454-2024Q3", "2887": "2887-2026Q3", "8112": "8112-2026Q3"} {
		page, err := os.ReadFile("../provider/testdata/mops-t164sb01-" + name + ".html")
		if err != nil {
			t.Fatal(err)
		}
		pages[symbol] = page
	}
	var asked []string
	withoutMOPSRequests(t)
	mopsStatementPage = func(_ context.Context, _ *provider.Official, symbol string, year, season int) ([]byte, error) {
		asked = append(asked, fmt.Sprintf("%s %dQ%d", symbol, year, season))
		return pages[symbol], nil
	}
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2454','聯發科','twse','stock'),('8112','至上','twse','stock');
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockFinancialStatements',s,'2026-09-30','Revenue','{"type":"Revenue","value":1}',1 FROM unnest(ARRAY['2454','8112']) s`); err != nil {
		t.Fatal(err)
	}
	var id int64
	if err := s.DB.QueryRow(ctx, `INSERT INTO jobs(kind,params,state) VALUES('mops-income',$1,'running') RETURNING id`,
		marshal(Params{Start: "2026-06-30", End: "2026-12-31"})).Scan(&id); err != nil {
		t.Fatal(err)
	}
	j := job{ID: id, Kind: "mops-income", Params: Params{Start: "2026-06-30", End: "2026-12-31"}}
	for step := range 3 {
		j.Prepared = step > 0
		s.DB.Exec(ctx, "UPDATE jobs SET state='running' WHERE id=$1", id)
		if err := w.mopsIncomeStep(ctx, j); err != nil {
			t.Fatal(err)
		}
	}
	stored := func() (out []string) {
		rows, err := s.DB.Query(ctx, `SELECT symbol||' '||date||' '||record_key||' '||(payload->>'type')||' '||(payload->>'value') FROM dataset_records
			WHERE dataset='MOPSPreferredCapital' ORDER BY symbol,date`)
		if err != nil {
			t.Fatal(err)
		}
		if out, err = pgx.CollectRows(rows, pgx.RowTo[string]); err != nil {
			t.Fatal(err)
		}
		return out
	}
	if got, want := stored(), []string{"8112 2026-09-30 preferred 3120 300000000"}; !slices.Equal(got, want) {
		t.Fatalf("the nightly import kept %v, want %v", got, want)
	}
	asked = nil
	quiet := func(string) {}
	if err := ImportMOPSPreferred(ctx, s, nil, []string{"8112", "2887"}, "2025Q4", "2026Q1", 0, quiet); err != nil {
		t.Fatal(err)
	}
	if err := ImportMOPSPreferred(ctx, s, nil, []string{"2887"}, "2025Q4", "2026Q2", 0, quiet); err != nil {
		t.Fatal(err)
	}
	if want := []string{"8112 2025Q4", "8112 2026Q1", "2887 2025Q4", "2887 2026Q1", "2887 2026Q2"}; !slices.Equal(asked, want) {
		t.Fatalf("the backfill asked %v, want %v", asked, want)
	}
	if got, want := stored(), []string{"2887 2025-12-31 preferred 31103 13946680000", "2887 2026-03-31 preferred 31103 13946680000", "2887 2026-06-30 preferred 31103 13946680000",
		"8112 2025-12-31 preferred 3120 300000000", "8112 2026-03-31 preferred 3120 300000000", "8112 2026-09-30 preferred 3120 300000000"}; !slices.Equal(got, want) {
		t.Fatalf("stored %v, want %v", got, want)
	}
}

// withoutMOPSRequests answers every page as one that does not exist, until the
// test sets its own.
func withoutMOPSRequests(t *testing.T) {
	consolidated, individual, pause := mopsStatementPage, mopsIndividualPage, mopsPagePause
	t.Cleanup(func() { mopsStatementPage, mopsIndividualPage, mopsPagePause = consolidated, individual, pause })
	none := func(context.Context, *provider.Official, string, int, int) ([]byte, error) {
		return []byte("<html></html>"), nil
	}
	mopsStatementPage, mopsIndividualPage, mopsPagePause = none, none, 0
}

// A company without subsidiaries has its own statements only. They are kept
// when their total assets are those of the provider's statement.
func TestMOPSIncomeReadsCompaniesWithoutSubsidiaries(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	page, err := os.ReadFile("../provider/testdata/mops-t164sb01-2836-2026Q3-individual.html")
	if err != nil {
		t.Fatal(err)
	}
	withoutMOPSRequests(t)
	var asked []string
	mopsIndividualPage = func(_ context.Context, _ *provider.Official, symbol string, year, season int) ([]byte, error) {
		asked = append(asked, fmt.Sprintf("%s %dQ%d", symbol, year, season))
		return page, nil
	}
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2836','高雄銀','twse','stock'),('2837','另一家','twse','stock');
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
			('TaiwanStockFinancialStatements','2836','2026-06-30','EPS','{"type":"EPS","value":0.2}',1),
			('TaiwanStockFinancialStatements','2836','2026-09-30','EPS','{"type":"EPS","value":0.22}',1),
			('TaiwanStockFinancialStatements','2837','2026-09-30','EPS','{"type":"EPS","value":0.22}',1),
			('TaiwanStockBalanceSheet','2836','2026-06-30','TotalAssets','{"type":"TotalAssets","value":356482246000}',1),
			('TaiwanStockBalanceSheet','2836','2026-09-30','TotalAssets','{"type":"TotalAssets","value":356482246000}',1),
			('TaiwanStockBalanceSheet','2837','2026-09-30','TotalAssets','{"type":"TotalAssets","value":400000000000}',1)`); err != nil {
		t.Fatal(err)
	}
	var id int64
	params := Params{Start: "2026-07-01", End: "2026-12-31"}
	if err := s.DB.QueryRow(ctx, `INSERT INTO jobs(kind,params,state) VALUES('mops-income',$1,'running') RETURNING id`, marshal(params)).Scan(&id); err != nil {
		t.Fatal(err)
	}
	for step := range 3 {
		s.DB.Exec(ctx, "UPDATE jobs SET state='running' WHERE id=$1", id)
		if err := w.mopsIncomeStep(ctx, job{ID: id, Kind: "mops-income", Params: params, Prepared: step > 0}); err != nil {
			t.Fatal(err)
		}
	}
	read := func(query string, args ...any) string {
		var text string
		if err := s.DB.QueryRow(ctx, query, args...).Scan(&text); err != nil {
			t.Fatal(err)
		}
		return text
	}
	if got := read(`SELECT string_agg(symbol||' '||state,', ' ORDER BY symbol) FROM job_items WHERE job_id=$1`, id); got != "2836 fetched, 2837 no_data" {
		t.Fatalf("items: %s", got)
	}
	const kept = `SELECT string_agg(symbol||' '||date||' '||record_key||' '||(payload->>'value'),', ' ORDER BY symbol,date,record_key) FROM dataset_records
		WHERE dataset='MOPSPreferredCapital' OR dataset='MOPSIncomeStatement' AND record_key='67500/3'`
	if got := read(kept); got != "2836 2026-09-30 67500/3 220, 2836 2026-09-30 preferred 400000000" {
		t.Fatalf("kept %s", got)
	}
	if source := read(`SELECT DISTINCT payload->>'source' FROM dataset_records WHERE dataset='MOPSIncomeStatement'`); source != provider.MOPSIndividualURL("2836", 2026, 3) {
		t.Fatalf("source %s", source)
	}
	// The backfill asks for the individual page of the quarters that the
	// provider has and the site lacks, and for no other.
	asked = nil
	mopsStatementPage = func(_ context.Context, _ *provider.Official, symbol string, year, season int) ([]byte, error) {
		t.Errorf("asked for the consolidated page of %s %dQ%d", symbol, year, season)
		return nil, nil
	}
	if err := ImportMOPSIncome(ctx, s, nil, []string{"2836"}, "2026Q1", "2026Q3", true, 0, func(string) {}); err != nil {
		t.Fatal(err)
	}
	if want := []string{"2836 2026Q2"}; !slices.Equal(asked, want) {
		t.Fatalf("the backfill asked %v, want %v", asked, want)
	}
}

func TestMOPSIncomeIsScheduled(t *testing.T) {
	for _, s := range provider.ReleaseSchedules() {
		if s.Dataset == provider.MOPSIncomeSchedule && s.Check == "22:00" && len(s.Weekdays) == 7 {
			return
		}
	}
	t.Fatal("the MOPS income import has no release schedule")
}

// The nightly MOPS jobs queue the last two quarters, not the history.
func TestMOPSReleaseStartCoversRecentQuarters(t *testing.T) {
	for date, want := range map[string]string{
		"2026-12-04": "2026-06-04", // 2026 Q2 and Q3
		"2026-04-01": "2025-10-01", // 2025 Q4, the annual report
		"2020-05-15": MOPSIncomeStart,
		"bad":        MOPSIncomeStart,
	} {
		if got := mopsReleaseStart(date); got != want {
			t.Errorf("%s: %s, want %s", date, got, want)
		}
	}
}

// The MOPS and document lanes claim their own jobs beside the FinMind
// downloads, which no longer wait behind them.
func TestSourceLanesClaimTheirOwnJobs(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	if _, err := s.DB.Exec(ctx, `INSERT INTO jobs(id,kind,params,state,next_run) VALUES
		(901,'mops-income','{"purpose":"mops-income"}','queued',now()),
		(902,'mops-function','{"purpose":"mops-function"}','queued',now()),
		(903,'datasets','{"datasets":["TaiwanStockDividend"],"symbols":["2330"]}','queued',now())`); err != nil {
		t.Fatal(err)
	}
	for lane, want := range map[string]int64{"download": 903, "mops": 901, "document": 902} {
		w := Worker{S: s, Lane: lane}
		j, err := w.claim(ctx)
		if err != nil || j.ID != want {
			t.Errorf("%s lane claimed %d, want %d: %v", lane, j.ID, want, err)
		}
	}
}
