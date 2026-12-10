package httpapi

import (
	"context"
	"fmt"
	"reflect"
	"testing"

	"twstock/internal/jobs"
)

func TestShortDirectionMatchesStockChartLots(t *testing.T) {
	f := recoverySetup(t)
	const cutoff = "2026-10-30"
	f.sql(t, `INSERT INTO instruments(symbol,name,market) VALUES('2330','fixture','twse');
	INSERT INTO calendar(market,date,is_open,source)
	SELECT 'all',d,true,'test' FROM generate_series('2026-10-01'::date,'2026-10-30','1 day')d WHERE extract(isodow from d)<6;
	INSERT INTO prices(symbol,date,volume,market,source,revision) SELECT '2330',date,1000000,'twse','test',1 FROM calendar;
	INSERT INTO institutional(symbol,date,trust_buy,trust_sell,source,revision) SELECT '2330',date,0,0,'test',1 FROM calendar;
	INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) SELECT '2330',date,5000,0,15,'test',1 FROM calendar;
	INSERT INTO broker_branch_days(symbol,date,row_count,revision) SELECT '2330',date,1,1 FROM calendar;
	INSERT INTO broker_branch_daily(symbol,date,branch_id,name,buy,sell,revision)
	SELECT '2330',date,'A','branch',CASE WHEN date='2026-10-30' THEN 50500 ELSE 999 END,
	 CASE WHEN date='2026-10-30' THEN 0 ELSE 1001 END,1 FROM calendar;`)
	f.sql(t, "INSERT INTO watchlists(user_id,symbol) VALUES($1,'2330')", f.uid)
	w := jobs.Worker{S: f.app.S}
	analyze := func(rule int64) {
		t.Helper()
		if err := w.Analyze(context.Background(), "2330", "finmind", rule, cutoff, cutoff); err != nil {
			t.Fatal(err)
		}
	}
	get := func(path string) []any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if status != 200 {
			t.Fatal(path, status, out)
		}
		return out["items"].([]any)
	}
	analyze(0)
	analyze(1)
	signalPath := "/signals/2330?exact=true&date=" + cutoff
	signal := get(signalPath)[0].(map[string]any)
	metrics := signal["metrics"].(map[string]any)
	points := get("/indicators/2330/history?algorithm=interval&broker_rounding=daily_lots&end=" + cutoff)
	windows := points[len(points)-1].(map[string]any)["broker"].([]any)
	for i, n := range []int{1, 5, 10, 20} {
		cardLots := windows[i].(map[string]any)["net_shares"].(float64) / 1000
		if cardLots != float64(51-n) || metrics[fmt.Sprintf("broker_lots_%d", n)] != cardLots {
			t.Fatalf("%d day card %v, SOP %v", n, cardLots, metrics)
		}
	}
	legacySignal := get(signalPath + "&rule_id=1")[0].(map[string]any)
	if signal["direction"] != "bullish" || legacySignal["direction"] != "neutral" {
		t.Fatal("incorrect direction or legacy rule")
	}
	for _, watch := range []string{"false", "true"} {
		items := get("/instruments?direction=bullish&date=" + cutoff + "&watch=" + watch)
		if len(items) != 1 || items[0].(map[string]any)["symbol"] != "2330" {
			t.Fatal(watch, items)
		}
		row := items[0].(map[string]any)
		percent := row["percent_direction"].(map[string]any)
		if percent["direction"] != legacySignal["direction"] ||
			!reflect.DeepEqual(percent["conditions"], legacySignal["evidence"].(map[string]any)["direction_conditions"]) {
			t.Fatal("percentage column differs from the original rule", percent)
		}
		ev := signal["evidence"].(map[string]any)
		if !reflect.DeepEqual(row["direction_conditions"], ev["direction_conditions"]) ||
			row["direction_basis"] != ev["direction_basis"] ||
			row["direction_trust_min"] != ev["thresholds"].(map[string]any)["direction_trust_min"] {
			t.Fatal("list direction evidence differs from saved signal", row)
		}
		if !reflect.DeepEqual(signal["percent_direction"], percent) || signal["direction_trust_min"] != row["direction_trust_min"] {
			t.Fatal("stock page %短線方向 differs from the list", signal["percent_direction"], percent)
		}
	}
	old := get("/instruments?date=" + cutoff + "&rule_id=1")[0].(map[string]any)
	if old["direction_basis"] != nil || old["direction_trust_min"] != .02 || old["direction_conditions"] == nil {
		t.Fatal("legacy percentage evidence", old)
	}
	f.sql(t, `UPDATE institutional SET trust_buy=3000 WHERE date='2026-10-30'`)
	analyze(0)
	if get(signalPath)[0].(map[string]any)["direction"] != "neutral" {
		t.Fatal("投信 3 張僅占 0.3%，未達 2%")
	}
	f.sql(t, `DELETE FROM analysis_refresh; DELETE FROM broker_branch_days WHERE date='2026-10-28'`)
	if f.count(t, `SELECT count(*) FROM analysis_refresh WHERE symbol='2330' AND from_date='2026-10-28'`) != 1 {
		t.Fatal("分點修訂未觸發重算")
	}
	analyze(0)
	signal = get(signalPath)[0].(map[string]any)
	if signal["direction"] != "insufficient" || signal["metrics"].(map[string]any)["broker_lots_5"] != nil {
		t.Fatal("缺分點明細", signal)
	}
	incomplete := get("/instruments?date=" + cutoff)[0].(map[string]any)
	if incomplete["direction_conditions"] != nil || !reflect.DeepEqual(incomplete["missing"], signal["missing"]) {
		t.Fatal("missing direction evidence must remain unknown", incomplete)
	}
	if incomplete["percent_direction"].(map[string]any)["direction"] != "neutral" ||
		!reflect.DeepEqual(signal["percent_direction"], incomplete["percent_direction"]) {
		t.Fatal("missing interval lots must not suppress the percentage column")
	}
}
