package httpapi

import (
	"context"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"testing"

	"twstock/internal/pinescreen"
	"twstock/internal/research"
)

// A Pine Screener run end to end: the member's saved v6 indicator is copied
// into a screening run, the screening worker calculates each stock in Node
// with the stock page's Pine worker and reads, and the results keep each
// plot and alertcondition() on the last bar.
func TestPineScreenerRun(t *testing.T) {
	dist := os.Getenv("PINE_SCREEN_DIST")
	if dist == "" || os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set PINE_SCREEN_DIST (pine-runtime.js and pine-screen-host.cjs) and TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	f.app.PineDir = dist
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES
			('2330','台積電','twse','stock','2000-01-01'),('2317','鴻海','twse','stock','2000-01-01');
		INSERT INTO calendar(market,date,is_open,source)
		SELECT 'all',d::date,extract(isodow FROM d)<6,'fixture'
		FROM generate_series('2025-12-01'::date, '2026-03-31'::date, interval '1 day') d;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision)
		SELECT s,date,100+n,103+n,99+n,CASE WHEN s='2330' THEN 102+n ELSE 99+n END,1000*n,(102+n)*1000*n,1,'twse','fixture',1
		FROM (SELECT date,row_number() OVER(ORDER BY date) n FROM calendar
			WHERE is_open AND date BETWEEN '2025-12-01' AND '2026-03-02') days, (VALUES('2330'),('2317')) symbols(s);`)
	status, saved := otpHTTP(t, f.client, f.srv.URL, "POST", "/pine-scripts", map[string]any{"name": "篩選", "source": `//@version=6
indicator("篩選")
len = input.int(3, "Length", minval = 1)
plot(close, "close")
plot(ta.sma(close, len), "sma 3", display = display.data_window)
plot(close / 3, "third", precision = 4)
plot(volume, "volume", format = format.volume)
alertcondition(close > open, "Up", "up")`})
	if status != 201 && status != 200 {
		t.Fatal(status, saved)
	}
	script := int64(saved["id"].(float64))
	scope := map[string]any{"markets": []string{"twse"}, "symbols": []string{"2330", "2317", "9999"}, "include_etf": false, "watch_only": false,
		"pine": map[string]any{"script_id": script, "timeframe": "1D", "bars": 500}}
	status, run := otpHTTP(t, f.client, f.srv.URL, "POST", "/screening-runs", map[string]any{"date": "2026-03-02", "definition": scope})
	if status != 202 {
		t.Fatal(status, run)
	}
	rid, jid := int64(run["id"].(float64)), int64(run["job_id"].(float64))
	// A Pine Screener run calculates one analysis date.
	status, refused := otpHTTP(t, f.client, f.srv.URL, "POST", "/screening-runs", map[string]any{"start": "2026-02-02", "end": "2026-03-02", "definition": scope})
	if status != 400 {
		t.Fatal(status, refused)
	}

	host := &pinescreen.Host{Node: "node", Script: filepath.Join(dist, "pine-screen-host.cjs")}
	defer host.Close()
	worker := research.ScreenWorker{S: f.app.S, Pine: pinescreen.Screener{Host: host, Read: f.app.PineScreenReader()}}
	f.sql(t, `UPDATE jobs SET state='running' WHERE id=$1`, jid)
	if err := worker.Step(context.Background(), jid, rid); err != nil {
		t.Fatal(err)
	}
	status, results := otpHTTP(t, f.client, f.srv.URL, "GET", fmt.Sprintf("/screening-runs/%d/results?date=2026-03-02&page_size=25", rid), nil)
	if status != 200 {
		t.Fatal(status, results)
	}
	rows := map[string]map[string]any{}
	for _, item := range results["items"].([]any) {
		row := item.(map[string]any)
		rows[row["symbol"].(string)] = row
	}
	if len(rows) != 3 || rows["9999"]["status"] != "unknown" {
		t.Fatalf("rows %v", rows)
	}
	days := f.count(t, `SELECT count(*) FROM calendar WHERE is_open AND date BETWEEN '2025-12-01' AND '2026-03-02'`)
	for symbol, close := range map[string]float64{"2330": float64(102 + days), "2317": float64(99 + days)} {
		row := rows[symbol]
		if row["status"] != "matched" {
			t.Fatalf("%s %v", symbol, row)
		}
		payload := row
		if payload["ticker"] != "TWSE:"+symbol || payload["bars"] != float64(days) {
			t.Fatalf("%s %v", symbol, payload)
		}
		plots := map[string]map[string]any{}
		for _, p := range payload["plots"].([]any) {
			plot := p.(map[string]any)
			plots[plot["title"].(string)] = plot
		}
		if plots["close"]["value"] != close || plots["close"]["previous"] != close-1 || plots["close"]["screener"] != true {
			t.Fatalf("%s close %v", symbol, plots["close"])
		}
		if plots["sma 3"]["value"] != close-1 || plots["sma 3"]["screener"] != false {
			t.Fatalf("%s sma %v", symbol, plots["sma 3"])
		}
		if math.Abs(plots["third"]["value"].(float64)-close/3) > 1e-9 || plots["third"]["precision"] != 4. || plots["volume"]["format"] != "volume" {
			t.Fatalf("%s %v %v", symbol, plots["third"], plots["volume"])
		}
		up := payload["alerts"].([]any)[0].(map[string]any)
		if up["title"] != "Up" || up["value"] != (symbol == "2330") || up["previous"] != (symbol == "2330") {
			t.Fatalf("%s alert %v", symbol, up)
		}
	}
	if f.count(t, `SELECT count(*) FROM jobs WHERE id=$1 AND state='completed' AND done=3`, jid) != 1 {
		t.Fatal("job not completed")
	}
	// The page reads a run's every stock at once, with the last two bars.
	status, all := otpHTTP(t, f.client, f.srv.URL, "GET", fmt.Sprintf("/pine-screening-runs/%d", rid), nil)
	if status != 200 || len(all["items"].([]any)) != 3 {
		t.Fatal(status, all)
	}
	pine := all["run"].(map[string]any)["pine"].(map[string]any)
	if pine["name"] != "篩選" || pine["source"] != nil || pine["timeframe"] != "1D" {
		t.Fatal(pine)
	}
	for _, item := range all["items"].([]any) {
		row := item.(map[string]any)
		if row["symbol"] != "2330" {
			continue
		}
		bar, previous := row["bar"].(map[string]any), row["previous_bar"].(map[string]any)
		if bar["close"] != float64(102+days) || previous["close"] != float64(101+days) || bar["open"] != float64(100+days) {
			t.Fatal(bar, previous)
		}
	}
	status, list := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-screening-runs", nil)
	if status != 200 || len(list["items"].([]any)) != 1 || list["items"].([]any)[0].(map[string]any)["state"] != "completed" {
		t.Fatal(status, list)
	}
	// The settings list the script's inputs, read by the server's engine, and
	// a run with an edited input calculates with it.
	status, settings := otpHTTP(t, f.client, f.srv.URL, "GET", fmt.Sprintf("/pine-scripts/%d/inputs", script), nil)
	if status != 200 || len(settings["inputs"].([]any)) != 1 {
		t.Fatal(status, settings)
	}
	input := settings["inputs"].([]any)[0].(map[string]any)
	if input["key"] != "len" || input["title"] != "Length" || input["type"] != "int" || input["defval"] != 3. {
		t.Fatal(input)
	}
	edited := map[string]any{"markets": []string{"twse"}, "symbols": []string{"2330"}, "include_etf": false, "watch_only": false,
		"pine": map[string]any{"script_id": script, "timeframe": "1D", "bars": 500, "inputs": map[string]any{"len": 1}}}
	status, second := otpHTTP(t, f.client, f.srv.URL, "POST", "/screening-runs", map[string]any{"date": "2026-03-02", "definition": edited})
	if status != 202 {
		t.Fatal(status, second)
	}
	rid2, jid2 := int64(second["id"].(float64)), int64(second["job_id"].(float64))
	f.sql(t, `UPDATE jobs SET state='running' WHERE id=$1`, jid2)
	if err := worker.Step(context.Background(), jid2, rid2); err != nil {
		t.Fatal(err)
	}
	status, all = otpHTTP(t, f.client, f.srv.URL, "GET", fmt.Sprintf("/pine-screening-runs/%d", rid2), nil)
	if status != 200 {
		t.Fatal(status, all)
	}
	for _, p := range all["items"].([]any)[0].(map[string]any)["plots"].([]any) {
		if plot := p.(map[string]any); plot["title"] == "sma 3" && plot["value"] != float64(102+days) {
			t.Fatal("the edited length was not used:", plot)
		}
	}
	var version string
	if err := f.app.S.DB.QueryRow(context.Background(), `SELECT engine_version FROM screening_runs WHERE id=$1`, rid).Scan(&version); err != nil || version != "pine:"+host.Runtime() {
		t.Fatal(version, host.Runtime(), err)
	}
}
