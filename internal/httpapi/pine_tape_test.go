package httpapi

import (
	"fmt"
	"testing"
	"time"
)

func TestPineTickBarsKeepExecutionsAndResetSession(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','驗收','twse','stock');
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockPriceTick','2330','2026-03-02',n::text,
			jsonb_build_object('Time', CASE WHEN n<=10 THEN '09:00:00.000901'
				WHEN n=11 THEN '09:00:00.004002' WHEN n=12 THEN '13:30:00' ELSE '14:30:00' END,
				'deal_price',n,'volume',2),1 FROM generate_series(1,13)n`)
	base := "/pine-tape/TWSE:2330?from=2026-03-02&to=2026-03-02&group=ticks&ticks="
	for _, factor := range []int{1, 10, 100, 1000} {
		code, response := otpHTTP(t, f.client, f.srv.URL, "GET", fmt.Sprintf("%s%d", base, factor), nil)
		if code != 200 {
			t.Fatal(code, response)
		}
		rows := response["items"].([]any)
		expected := (12+factor-1)/factor + 1
		if len(rows) != expected {
			t.Fatalf("%dT has %d candles, expected %d", factor, len(rows), expected)
		}
		first := rows[0].(map[string]any)
		last := rows[len(rows)-1].(map[string]any)
		if first["open"] != 1.0 || first["firstTrade"] != 0.0 || last["firstTrade"] != 0.0 || last["session"] != "afterhours" || last["volume"] != 2000.0 {
			t.Fatal(rows)
		}
		switch factor {
		case 1:
			for i := 0; i < 10; i++ {
				b := rows[i].(map[string]any)
				if b["openTime"] != first["openTime"] || b["closeTime"] != b["openTime"] || b["close"] != float64(i+1) {
					t.Fatal(b)
				}
			}
			if rows[11].(map[string]any)["atSessionClose"] != true {
				t.Fatal(rows[11])
			}
		case 10:
			if first["closeTime"] != first["openTime"] || first["high"] != 10.0 || first["low"] != 1.0 || first["close"] != 10.0 || first["volume"] != 20000.0 {
				t.Fatal(first)
			}
			fallthrough
		default:
			for _, row := range rows {
				if row.(map[string]any)["forming"] != false {
					t.Fatal(row)
				}
			}
		}
	}
	code, _ := otpHTTP(t, f.client, f.srv.URL, "GET", base+"3", nil)
	if code != 400 {
		t.Fatal("invalid tick interval", code)
	}
}

func TestPineTapeCountsRepeatedTradesInShares(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','驗收','twse','stock');
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockPriceTick','2330','2026-03-02',id::text,
			jsonb_build_object('Time',tm,'TickType',side,'deal_price',125.5,'volume',qty),1
		FROM (VALUES (1,'09:01:00',1,1),(2,'09:01:00',1,1),(3,'09:01:03',2,2),(4,'09:01:04',0,1),(5,'14:30:00',2,2))v(id,tm,side,qty)`)
	read := func(prefix, group string) []any {
		t.Helper()
		status, data := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-tape/"+prefix+":2330?from=2026-03-01&to=2026-03-02&group="+group, nil)
		if status != 200 {
			t.Fatalf("unexpected tape response %d %v", status, data)
		}
		return data["items"].([]any)
	}
	if len(read("TPEX", "dates")) != 0 || len(read("TWSE", "dates")) != 1 {
		t.Fatal("tape traded on the wrong venue")
	}
	points := read("TWSE", "day")
	if len(points) != 1 {
		t.Fatal(points)
	}
	level := points[0].(map[string]any)
	if level["buy"] != 2000.0 || level["sell"] != 2000.0 || level["unknown"] != 1000.0 || level["price"] != 125.5 {
		t.Fatal("regular tape volumes", level)
	}
	points = read("TWSE", "minute")
	if len(points) != 2 || points[0].(map[string]any)["minute"] != 541.0 || points[1].(map[string]any)["minute"] != 870.0 {
		t.Fatal("regular and after-hours minutes", points)
	}
}

func TestPineSecondBarsUseSourceOrderAndKeepEmptyIntervalsAbsent(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','驗收','twse','stock');
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockPriceTick','2330','2026-03-02',seq::text,
			jsonb_build_object('Time',tm,'deal_price',price,'volume',qty),1
		FROM (VALUES (10,'09:00:00',120,1),(2,'09:00:00',118,1),(11,'09:00:02.015',119,2),
		  (12,'09:00:15',125,1),(13,'13:30:00',132,1))v(seq,tm,price,qty)`)
	code, data := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-tape/TWSE:2330?from=2026-03-02&to=2026-03-02&group=seconds&seconds=5", nil)
	if code != 200 {
		t.Fatal(code, data)
	}
	rows := data["items"].([]any)
	if len(rows) != 3 {
		t.Fatal(rows)
	}
	first := rows[0].(map[string]any)
	if first["open"] != 118.0 || first["high"] != 120.0 || first["close"] != 119.0 || first["volume"] != 4000.0 {
		t.Fatal(first)
	}
	last := rows[2].(map[string]any)
	// Epoch milliseconds to the regular session close at 13:30 local.
	closeTime, _ := time.Parse(time.RFC3339, "2026-03-02T13:30:00+08:00")
	if last["closeTime"] != float64(closeTime.UnixMilli()) || last["openTime"] != float64(closeTime.UnixMilli()-5000) {
		t.Fatal(last)
	}
	for _, group := range []string{"levels&seconds=5", "prints"} {
		status, result := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-tape/TWSE:2330?from=2026-03-02&to=2026-03-02&group="+group, nil)
		if status != 200 {
			t.Fatal(status, result)
		}
		items := result["items"].([]any)
		if len(items) != 5 {
			t.Fatal(items)
		}
		openMS := float64(closeTime.Add(-270 * time.Minute).UnixMilli())
		first, second, third, last := items[0].(map[string]any), items[1].(map[string]any), items[2].(map[string]any), items[4].(map[string]any)
		if group == "prints" {
			if first["time"] != openMS || second["time"] != openMS || third["time"] != openMS+2015 || first["ambiguous"] != true || second["ambiguous"] != true || third["ambiguous"] != false {
				t.Fatal(items)
			}
		} else if first["time"] != openMS || third["time"] != openMS || last["time"] != float64(closeTime.UnixMilli()-5000) {
			t.Fatal(items)
		}
	}
}
