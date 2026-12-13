package httpapi

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"twstock/internal/research"
)

// 選股紀錄 shows the name of the 選股範本 each screening ran from; a
// refinement keeps its parent's.
func TestScreeningRunsKeepTheTemplateName(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO calendar SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-10-01'::date,'2026-11-06','1 day') d;
		INSERT INTO instruments(symbol,name,market,kind,listed_on) SELECT (9700+n)::text,'測試'||n,'twse','stock','2020-01-01' FROM generate_series(1,3)n;
		INSERT INTO prices(symbol,date,open,high,low,close,market,source,revision)
		SELECT symbol,date,p,p,p,p,'twse','test',1 FROM (SELECT symbol,date,100+symbol::int%3 p FROM instruments CROSS JOIN calendar WHERE is_open AND symbol BETWEEN '9701' AND '9703') q;`)
	request := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		code, data := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if code != want {
			t.Fatalf("%s %s: %d %v", method, path, code, data)
		}
		return data
	}
	d := research.DefaultScreen()
	d.Condition = research.Condition{Op: "gt", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: 100.}}
	run := request("POST", "/screening-runs", map[string]any{"definition": d, "date": "2026-11-06", "name": "  我的範本  "}, 202)
	f.sql(t, `UPDATE jobs SET state='running' WHERE id=$1`, int64(run["job_id"].(float64)))
	if err := (research.ScreenWorker{S: f.app.S}).Step(context.Background(), int64(run["job_id"].(float64)), int64(run["id"].(float64))); err != nil {
		t.Fatal(err)
	}
	child := request("POST", "/screening-runs", map[string]any{"definition": d, "date": "2026-11-06", "parent_run_id": run["id"]}, 202)
	unnamed := request("POST", "/screening-runs", map[string]any{"definition": d, "date": "2026-11-06"}, 202)
	request("POST", "/screening-runs", map[string]any{"definition": d, "date": "2026-11-06", "name": strings.Repeat("名", 101)}, 400)
	names := map[float64]any{}
	for _, item := range request("GET", "/screening-runs?page=1&page_size=10", nil, 200)["items"].([]any) {
		names[item.(map[string]any)["id"].(float64)] = item.(map[string]any)["name"]
	}
	want := map[float64]any{run["id"].(float64): "我的範本", child["id"].(float64): "我的範本", unnamed["id"].(float64): ""}
	if fmt.Sprint(names) != fmt.Sprint(want) {
		t.Fatal(names, want)
	}
}
