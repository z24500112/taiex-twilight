package jobs

import (
	"context"
	"os"
	"testing"

	"twstock/internal/provider"
)

// The scheduled import reads the report of each quarter whose provider
// statements are on the site and that lacks a note, and stores the note's
// natures by function; a quarter without a report is recorded as no data.
func TestMOPSFunctionJobReadsFiledQuarters(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	text, err := os.ReadFile("../provider/testdata/report-2454-2024Q3.txt")
	if err != nil {
		t.Fatal(err)
	}
	var asked []string
	defer func(previous func(context.Context, *provider.Official, string, int, int) (string, string, error)) {
		financialReportText = previous
	}(financialReportText)
	financialReportText = func(_ context.Context, _ *provider.Official, symbol string, year, season int) (string, string, error) {
		asked = append(asked, symbol)
		if season != 3 || year != 2024 {
			return "", "", nil
		}
		return string(text), "202403_2454_AI1.pdf", nil
	}
	_, err = s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2454','聯發科','twse','stock'),('0050','元大台灣50','twse','etf');
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockFinancialStatements',s,d,'Revenue','{"type":"Revenue","value":1}',1
		FROM unnest(ARRAY['2454','0050']) s CROSS JOIN unnest(ARRAY[date '2024-06-30',date '2024-09-30',date '2024-12-31']) d;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		VALUES('MOPSFunctionExpense','2454','2024-06-30','depreciation/3','{"type":"depreciation","months":3,"value":1}',1)`)
	if err != nil {
		t.Fatal(err)
	}
	var id int64
	if err = s.DB.QueryRow(ctx, `INSERT INTO jobs(kind,params,state) VALUES('mops-function',$1,'running') RETURNING id`,
		marshal(Params{Purpose: "mops-function", Start: MOPSIncomeStart, End: "2024-12-31"})).Scan(&id); err != nil {
		t.Fatal(err)
	}
	j := job{ID: id, Kind: "mops-function", Params: Params{Start: MOPSIncomeStart, End: "2024-12-31"}}
	if err = w.mopsFunctionStep(ctx, j); err != nil {
		t.Fatal(err)
	}
	var items int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM job_items WHERE job_id=$1`, id).Scan(&items)
	if items != 2 {
		t.Fatalf("queued %d items, want the stock's 2024 Q3 and Q4", items)
	}
	j.Prepared = true
	for range 3 {
		s.DB.Exec(ctx, "UPDATE jobs SET state='running' WHERE id=$1", id)
		if err = w.mopsFunctionStep(ctx, j); err != nil {
			t.Fatal(err)
		}
	}
	var cost, expense float64
	if err = s.DB.QueryRow(ctx, `SELECT (payload->>'cost')::float8,(payload->>'expense')::float8 FROM dataset_records
		WHERE dataset='MOPSFunctionExpense' AND symbol='2454' AND date='2024-09-30' AND record_key='depreciation/3'`).Scan(&cost, &expense); err != nil ||
		cost != 78823000 || expense != 3086412000 {
		t.Fatalf("2024 Q3 depreciation %v %v, %v", cost, expense, err)
	}
	var noData, state string
	s.DB.QueryRow(ctx, `SELECT state FROM job_items WHERE job_id=$1 AND start_date='2024-12-31'`, id).Scan(&noData)
	s.DB.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, id).Scan(&state)
	if noData != "no_data" || len(asked) != 2 || state != "completed" {
		t.Fatalf("Q4 %s, asked %v, job %s", noData, asked, state)
	}
}

func TestMOPSFunctionIsScheduled(t *testing.T) {
	for _, s := range provider.ReleaseSchedules() {
		if s.Dataset == provider.MOPSFunctionSchedule && s.Check == "22:30" && len(s.Weekdays) == 7 {
			return
		}
	}
	t.Fatal("the function note import has no release schedule")
}
