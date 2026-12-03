package httpapi

import (
	"context"
	"testing"
	"twstock/internal/store"
)

type testRequest func(string, string, any, bool, string) (int, map[string]any)

func testSponsorAPI(t *testing.T, s *store.Store, request testRequest) {
	ctx := context.Background()
	code, out := request("GET", "/datasets", nil, false, "")
	if code != 200 || len(out["items"].([]any)) < 40 {
		t.Fatal(code, out)
	}
	if _, e := s.DB.Exec(ctx, `INSERT INTO raw_data(source,dataset,symbol,date,payload,revision) VALUES('finmind','prices','2330','2026-11-01','[{"close":100}]',1),('finmind','prices','2330','2026-11-02','[{"close":101}]',1); INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockPrice','2330','2026-11-02','0','{"close":102}',2)`); e != nil {
		t.Fatal(e)
	}
	code, out = request("GET", "/stock-data/2330/TaiwanStockPrice?start=2026-11-01&end=2026-11-02", nil, false, "")
	if code != 200 || out["total"] != float64(2) || out["items"].([]any)[0].(map[string]any)["close"] != float64(102) {
		t.Fatal("expanded refresh hid old raw history or duplicated revised day", code, out)
	}
	if _, e := s.DB.Exec(ctx, `INSERT INTO raw_data(source,dataset,symbol,date,payload,revision) VALUES('twse_official','prices','2330','2026-11-01','{"收盤價":"100"}',3),('finmind','prices','2330','2026-10-31','{"error":"invalid response"}',3)`); e != nil {
		t.Fatal(e)
	}
	code, out = request("GET", "/stock-data/2330/TaiwanStockPrice?start=2026-10-31&end=2026-11-02", nil, false, "")
	if code != 200 || out["total"] != float64(2) {
		t.Fatal("mixed-source evidence must not crash or become provider records", code, out)
	}
	for _, path := range []string{"/realtime/status", "/realtime/quotes", "/realtime/heatmap", "/realtime/candles/2330?date=2026-11-04&interval=5", "/instruments/2330/datasets", "/stock-data/2330/TaiwanStockPrice?end=2026-10-29"} {
		code, out = request("GET", path, nil, false, "")
		if code != 200 {
			t.Fatal(path, code, out)
		}
	}
	for _, path := range []string{"/realtime/candles/2330?date=invalid", "/realtime/candles/2330?interval=3", "/stock-data/2330/not_allowed", "/stock-data/2330/TaiwanStockPER?start=bad"} {
		code, _ = request("GET", path, nil, false, "")
		if code != 400 && code != 404 {
			t.Fatal(path, code)
		}
	}
	code, out = request("POST", "/jobs", map[string]any{"kind": "datasets", "params": map[string]any{"start": "2025-10-27", "end": "2025-10-27", "symbols": []string{"2330"}, "datasets": []string{"TaiwanStockKBar"}}}, true, "")
	if code != 202 {
		t.Fatal(code, out)
	}
	code, _ = request("POST", "/jobs", map[string]any{"kind": "datasets", "params": map[string]any{"start": "2021-01-01", "end": "2025-10-27", "symbols": []string{"2330"}, "datasets": []string{"TaiwanStockKBar"}}}, true, "")
	if code != 400 {
		t.Fatal("unbounded minute download", code)
	}
	code, _ = request("POST", "/realtime/interest/2330", nil, false, "")
	if code != 403 {
		t.Fatal("missing csrf accepted")
	}
	code, _ = request("POST", "/realtime/interest/2330", map[string]any{}, true, "")
	if code != 200 {
		t.Fatal(code)
	}
	_, e := s.DB.Exec(ctx, `INSERT INTO official_minutes(symbol,date,minute,session,open,high,low,close,volume,revision) VALUES('2330','2026-11-04','2026-11-04 09:00:00+08','regular',100,103,99,102,1000,1),('2330','2026-11-04','2026-11-04 09:01:00+08','regular',102,104,100,103,2000,1)`)
	if e != nil {
		t.Fatal(e)
	}
	code, out = request("GET", "/realtime/candles/2330?date=2026-11-04&interval=5", nil, false, "")
	if code != 200 {
		t.Fatal(code, out)
	}
	bars := out["items"].([]any)
	if len(bars) != 1 {
		t.Fatal(out)
	}
	b := bars[0].(map[string]any)
	if b["open"] != float64(100) || b["close"] != float64(103) || b["volume"] != float64(3000) || b["source"] != "official" {
		t.Fatal(b)
	}
	now := store.TaipeiNow()
	date := now.Format("2006-01-02")
	previous := now.AddDate(0, 0, -1)
	_, e = s.DB.Exec(ctx, `INSERT INTO realtime_quotes(symbol,trading_date,source_time,fetched_at,payload) VALUES('2330',$1,$2,$3,'{"symbol":"2330","name":"台積電","market":"twse","kind":"stock","industry":"舊產業","trading_date":"2000-01-01","total_amount":100000,"change_rate":0,"close":100}')`, previous.Format("2006-01-02"), previous, now)
	if e != nil {
		t.Fatal(e)
	}
	for _, path := range []string{"/realtime/quotes", "/realtime/quotes?symbols=2330", "/realtime/heatmap"} {
		code, out = request("GET", path, nil, false, "")
		if code != 200 || len(out["items"].([]any)) != 0 || out["excluded_count"] != float64(1) || out["date"] != date {
			t.Fatal("previous day leaked", path, code, out)
		}
	}
	_, e = s.DB.Exec(ctx, `UPDATE realtime_quotes SET trading_date=$1,source_time=$2 WHERE symbol='2330';`, date, now)
	if e != nil {
		t.Fatal(e)
	}
	_, e = s.DB.Exec(ctx, `UPDATE instruments SET industry='半導體業' WHERE symbol='2330'`)
	if e != nil {
		t.Fatal(e)
	}
	code, out = request("GET", "/realtime/quotes?symbols=2330", nil, false, "")
	if code != 200 || len(out["items"].([]any)) != 1 {
		t.Fatal(code, out)
	}
	quote := out["items"].([]any)[0].(map[string]any)
	if quote["trading_date"] != date || quote["change_rate"] != float64(0) {
		t.Fatal("date or zero quote lost", quote)
	}
	code, out = request("GET", "/realtime/heatmap", nil, false, "")
	if code != 200 || len(out["items"].([]any)) != 1 {
		t.Fatal("heatmap", code, out)
	}
	if out["items"].([]any)[0].(map[string]any)["industry"] != "半導體業" || len(out["industries"].([]any)) != 1 {
		t.Fatal("industry metadata", out)
	}
	code, out = request("GET", "/realtime/heatmap?industry=不存在的分類", nil, false, "")
	if code != 200 || len(out["items"].([]any)) != 0 || len(out["industries"].([]any)) != 1 {
		t.Fatal("industry filtering", out)
	}
	code, out = request("GET", "/realtime/heatmap?basis=market_value", nil, false, "")
	if code != 200 || len(out["items"].([]any)) != 0 || out["missing"] != float64(1) {
		t.Fatal("missing cap invented", code, out)
	}
}
