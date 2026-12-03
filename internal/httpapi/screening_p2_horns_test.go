package httpapi

import (
	"context"
	"fmt"
	"os"
	"testing"

	"twstock/internal/research"
)

func TestScreeningP2Matches1802Chart(t *testing.T) {
	f := recoverySetup(t)
	data, err := os.ReadFile("../../testdata/p2-horns-1802.json")
	if err != nil {
		t.Fatal(err)
	}
	f.sql(t, "INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('1802','台玻','twse','stock','2000-01-01')")
	f.sql(t, `INSERT INTO prices(symbol,date,open,high,low,close,volume,market,source,revision)
		SELECT '1802',(b->>0)::date,(b->>1)::numeric,(b->>2)::numeric,(b->>3)::numeric,
		(b->>4)::numeric,(b->>5)::bigint,'twse','TWSE',1 FROM jsonb_array_elements($1::jsonb->'bars') b`, string(data))
	f.sql(t, `INSERT INTO calendar(market,date,is_open,source) SELECT 'all',date,true,'TWSE' FROM prices WHERE symbol='1802'`)
	request := func(method, path string, body any, status int) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if code != status {
			t.Fatalf("%s %s: %d %v", method, path, code, out)
		}
		return out
	}
	for _, tc := range []struct {
		field      string
		lookback   int
		start, end string
		want       []bool
	}{
		{"boll_bull_horn", 0, "2026-10-06", "2026-10-08", []bool{false, true, false}},
		{"boll_bull_horn", 120, "2026-10-06", "2026-10-08", []bool{false, true, true}},
		{"boll_bear_horn", 60, "2026-09-15", "2026-09-15", []bool{true}},
		{"boll_bear_horn", 120, "2026-10-06", "2026-10-08", []bool{false, false, false}},
	} {
		d := research.DefaultScreen()
		d.HornLookback, d.Symbols = tc.lookback, []string{"1802"}
		d.Sort = research.Operand{Field: "close"}
		d.Condition = research.Condition{Op: "eq", Left: research.Operand{Field: tc.field}, Right: research.Operand{Value: true}}
		run := request("POST", "/screening-runs", map[string]any{"definition": d, "start": tc.start, "end": tc.end}, 202)
		job, id := int64(run["job_id"].(float64)), int64(run["id"].(float64))
		f.sql(t, "UPDATE jobs SET state='running' WHERE id=$1", job)
		if err := (research.ScreenWorker{S: f.app.S}).Step(context.Background(), job, id); err != nil {
			t.Fatal(err)
		}
		base := fmt.Sprintf("/screening-runs/%d", id)
		progress := request("GET", base, nil, 200)
		days := progress["days"].([]any)
		if len(days) != len(tc.want) || progress["definition"].(map[string]any)["horn_lookback"] != float64(max(60, tc.lookback)) {
			t.Fatal(progress)
		}
		for i, expected := range tc.want {
			date := days[i].(map[string]any)["date"].(string)
			result := request("GET", base+"/results/1802?date="+date, nil, 200)
			status := "unmatched"
			if expected {
				status = "matched"
			}
			if result["status"] != status || result["values"].(map[string]any)[tc.field] != expected {
				t.Fatalf("%s %s lookback %d: want %s, got %v", date, tc.field, tc.lookback, status, result)
			}
		}
	}
}
