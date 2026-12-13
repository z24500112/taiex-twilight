package httpapi

import (
	"bytes"
	"context"
	"encoding/csv"
	"fmt"
	"io"
	"reflect"
	"strings"
	"testing"

	"github.com/xuri/excelize/v2"
	"twstock/internal/research"
)

func TestScreeningRangeDailyParityAndExport(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO calendar SELECT 'all',d,extract(isodow from d)<6,'test'
		FROM generate_series('2026-10-19'::date,'2026-11-20','1 day') d;
		INSERT INTO instruments(symbol,name,market,kind,listed_on)
		SELECT (9700+n)::text,'測試'||n,'twse','stock','2020-01-01' FROM generate_series(1,28)n;
		INSERT INTO prices(symbol,date,open,high,low,close,market,source,revision)
		SELECT symbol,date,p,p,p,p,'twse','test',1 FROM (
			SELECT symbol,date,CASE WHEN date='2026-11-03' THEN 1 ELSE 100+(date-'2026-10-01'::date)+symbol::int%4 END p
			FROM instruments CROSS JOIN calendar WHERE is_open AND symbol BETWEEN '9701' AND '9727') q;`)
	request := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		code, data := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if code != want {
			t.Fatalf("%s %s: %d %v", method, path, code, data)
		}
		return data
	}
	d := research.DefaultScreen()
	d.Condition = research.Condition{Op: "gt", Left: research.Operand{Field: "close"}, Right: research.Operand{Field: "sma", Period: 5}}
	d.Sort = research.Operand{Field: "close"}
	body := map[string]any{"definition": d, "start": "2026-11-02", "end": "2026-11-20"}
	const runs = "/screening-runs"
	for _, bad := range []map[string]any{{"start": "2026-11-02"}, {"start": "2026-11-04", "end": "2026-11-02"}, {"start": "2026-11-07", "end": "2026-11-08"}, {"date": "2026-11-02", "start": "2026-11-02", "end": "2026-11-20"}} {
		bad["definition"] = d
		request("POST", runs, bad, 400)
	}
	start := func(body map[string]any) map[string]any { return request("POST", runs, body, 202) }
	path := func(run map[string]any) string { return fmt.Sprintf("%s/%.0f", runs, run["id"]) }
	step := func(run map[string]any) {
		t.Helper()
		id, job := int64(run["id"].(float64)), int64(run["job_id"].(float64))
		f.sql(t, `UPDATE jobs SET state='running' WHERE id=$1`, job)
		if err := (research.ScreenWorker{S: f.app.S}).Step(context.Background(), job, id); err != nil {
			t.Fatal(err)
		}
	}
	batch := start(body)
	root := path(batch)
	progress := func() map[string]any { return request("GET", root, nil, 200) }
	days := progress()["days"].([]any)
	if len(days) != 15 || batch["total"] != 420.0 || batch["date"] != "2026-11-20" {
		t.Fatal(batch, days)
	}
	// Pause at the first saved batch. A run computes each stock on all its
	// days, so no day is complete before the run is.
	f.sql(t, fmt.Sprintf(`CREATE FUNCTION pause_screen() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN NEW.state:='paused'; RETURN NEW; END $$;
		CREATE TRIGGER pause_screen BEFORE UPDATE ON jobs FOR EACH ROW
		WHEN (NEW.id=%.0f AND OLD.done=0 AND NEW.done>0) EXECUTE FUNCTION pause_screen()`, batch["job_id"]))
	step(batch)
	p := progress()
	if done := p["done"].(float64); p["state"] != "paused" || done <= 0 || done >= 420 {
		t.Fatal(p)
	}
	for _, day := range p["days"].([]any) {
		if day.(map[string]any)["completed_at"] != nil {
			t.Fatal("a day completed before the run", day)
		}
	}
	var symbol, date string
	if err := f.app.S.DB.QueryRow(context.Background(), `SELECT symbol,date::text FROM screening_results WHERE run_id=$1 ORDER BY date DESC,symbol LIMIT 1`,
		int64(batch["id"].(float64))).Scan(&symbol, &date); err != nil {
		t.Fatal(err)
	}
	evidenceURL := root + "/results/" + symbol + "?date=" + date
	before := request("GET", evidenceURL, nil, 200)
	request("GET", root+"/export?format=json&date=2026-11-02", nil, 409)
	request("GET", root+"/export?scope=range&format=json", nil, 409)
	request("POST", runs, map[string]any{"parent_run_id": batch["id"], "date": "2026-11-02", "definition": d}, 409)
	step(batch)
	if after := request("GET", evidenceURL, nil, 200); !reflect.DeepEqual(before, after) {
		t.Fatal("resume overwrote stored evidence")
	}
	p = progress()
	if p["state"] != "completed" || p["done"] != 420.0 || p["days"].([]any)[1].(map[string]any)["matched"] != 0.0 {
		t.Fatal(p)
	}
	request("GET", root+"/export?format=json&date=2026-11-02", nil, 200)
	child := start(map[string]any{"parent_run_id": batch["id"], "date": "2026-11-02", "definition": d})
	if child["total"] != 27.0 || child["date"] != "2026-11-02" {
		t.Fatal(child)
	}
	request("GET", root+"/results?date=2026-11-07", nil, 400)
	request("POST", runs, map[string]any{"parent_run_id": batch["id"], "date": "2026-11-03", "definition": d}, 409)

	const order = "&sort=close&direction=asc"
	var expected []any
	categories := map[string][]any{"matched": {}, "unmatched": {}, "unknown": {}}
	for _, v := range days {
		date := v.(map[string]any)["date"].(string)
		single := start(map[string]any{"definition": d, "date": date})
		step(single)
		// Page through each side independently, including all three states.
		for page := 1; page <= 2; page++ {
			query := fmt.Sprintf("/results?page_size=25&page=%d%s", page, order)
			want := request("GET", path(single)+query, nil, 200)["items"].([]any)
			got := request("GET", root+query+"&date="+date, nil, 200)["items"].([]any)
			for _, items := range [][]any{got, want} {
				for _, item := range items {
					delete(item.(map[string]any), "evaluated_at")
				}
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("daily result mismatch on %s page %d", date, page)
			}
		}
		rows := request("GET", path(single)+"/export?format=json&status="+order, nil, 200)["items"].([]any)
		dayRows := request("GET", root+"/export?format=json&status=&date="+date+order, nil, 200)["items"].([]any)
		if !reflect.DeepEqual(dayRows, rows) {
			t.Fatal("daily export mismatch", date)
		}
		expected = append(expected, rows...)
		for _, r := range rows {
			status := r.(map[string]any)["status"].(string)
			categories[status] = append(categories[status], r)
		}
	}
	exportURL := root + "/export?scope=range" + order + "&page=2&page_size=25"
	categories[""] = expected
	for status, want := range categories {
		if got := request("GET", exportURL+"&format=json&status="+status, nil, 200)["items"]; !reflect.DeepEqual(got, want) {
			t.Fatal("range category mismatch", status)
		}
	}
	if got := request("GET", exportURL+"&format=json", nil, 200)["items"]; !reflect.DeepEqual(got, categories["matched"]) {
		t.Fatal("default export category")
	}
	for _, format := range []string{"xlsx", "csv"} {
		resp, err := f.client.client.Get(f.srv.URL + "/api/v1" + exportURL + "&status=&format=" + format)
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil || resp.StatusCode != 200 || !strings.Contains(resp.Header.Get("Content-Disposition"), "2026-11-02_2026-11-20") {
			t.Fatal(format, err, resp.Status)
		}
		var rows [][]string
		if format == "xlsx" {
			book, err := excelize.OpenReader(bytes.NewReader(data))
			if err != nil {
				t.Fatal(err)
			}
			if len(book.GetSheetList()) != 1 {
				t.Fatal(book.GetSheetList())
			}
			rows, err = book.GetRows("選股結果")
			book.Close()
			if err != nil {
				t.Fatal(err)
			}
		} else {
			rows, err = csv.NewReader(bytes.NewReader(bytes.TrimPrefix(data, []byte("\uFEFF")))).ReadAll()
			if err != nil {
				t.Fatal(err)
			}
		}
		if len(rows) != len(expected)+1 {
			t.Fatal(format, len(rows))
		}
		for i, row := range rows[1:] {
			v := expected[i].(map[string]any)
			if row[0] != v["symbol"] || row[3] != v["date"] {
				t.Fatal(format, i, row)
			}
		}
	}
	d.Symbols = []string{"9701"}
	d.Condition.Right = research.Operand{Value: 99999.0}
	body["definition"] = d
	empty := start(body)
	step(empty)
	out := request("GET", path(empty)+"/export?scope=range&format=json", nil, 200)
	if len(out["items"].([]any)) != 0 || len(out["columns"].([]any)) == 0 {
		t.Fatal(out)
	}
}
