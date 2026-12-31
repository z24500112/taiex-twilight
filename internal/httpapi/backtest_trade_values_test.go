package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/xuri/excelize/v2"
	"twstock/internal/realtime"
	"twstock/internal/research"
)

// The values beside a backtest's round trips, through the site: worked out
// once and kept, those the conditions of the trades read, gone with the
// backtest, worked out again when it has been continued or some came late;
// for those who may read the backtest only. And the file of the trips.
func TestBacktestTradeValues(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('1101','台泥','twse','stock','1962-02-09'),('2330','台積電','twse','stock','1994-09-05'),('2603','長榮','twse','stock','1987-09-21');
		INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-01-01'::date,'2026-10-30','1 day')d;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision)
		SELECT i.symbol,c.date,v,v+1,v-1,v,10000000,v*10000000,'twse','test',1
		FROM instruments i CROSS JOIN (SELECT date,row_number() OVER (ORDER BY date) n FROM calendar WHERE is_open) c
		CROSS JOIN LATERAL (SELECT round((100+15*sin(c.n/6.0+ascii(right(i.symbol,1))))::numeric,2) v) x;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockPriceLimit',symbol,date,'test',jsonb_build_object('limit_up',1000,'limit_down',1),1 FROM prices;
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status) SELECT s,ds,'2026-01-01','2026-10-30','test','no_data'
		FROM unnest(ARRAY['1101','2330','2603']) s, unnest(ARRAY['TaiwanStockDividend','TaiwanStockSplitPrice','TaiwanStockCapitalReductionReferencePrice']) ds;`)
	position := func(op string, v float64) research.Condition {
		return research.Condition{Op: op, Left: research.Operand{Field: "boll_position"}, Right: research.Operand{Value: v}}
	}
	d := research.DefaultDefinition()
	d.Markets, d.Entry, d.Exit = []string{"twse"}, position("lt", -5), position("gt", 5)
	d.HoldDays, d.MaxPositions, d.Allocation = 200, 3, .3
	call := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if code != want {
			t.Fatal(method, path, code, out)
		}
		return out
	}
	strategy := int64(call("POST", "/strategies", map[string]any{"name": "位階/驗收", "definition": d}, 200)["id"].(float64))
	version := int64(call("POST", fmt.Sprintf("/strategies/%d/versions", strategy), map[string]any{}, 201)["id"].(float64))
	started := call("POST", "/backtests", map[string]any{"version_id": version, "start": "2026-03-02", "end": "2026-10-28", "fill_missing": false}, 202)
	run, job := int64(started["id"].(float64)), int64(started["job_id"].(float64))
	path := fmt.Sprintf("/backtests/%d/", run)
	if got := call("GET", path+"trade-values", nil, 200); got["state"] != "running" {
		t.Fatal(got)
	}
	if got := call("POST", path+"trips-export", map[string]any{"columns": []string{"boll_position"}, "trips": []int{}}, 409); !strings.Contains(got["error"].(string), "跑完") {
		t.Fatal(got)
	}

	worker, stop := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- (research.Worker{S: f.app.S}).Run(worker) }()
	defer func() { stop(); <-done }()
	state := ""
	for deadline := time.Now().Add(60 * time.Second); time.Now().Before(deadline) && state != "completed" && state != "needs_input"; time.Sleep(50 * time.Millisecond) {
		f.app.S.DB.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, job).Scan(&state)
	}
	if state != "completed" {
		var missing string
		f.app.S.DB.QueryRow(ctx, `SELECT preflight->>'missing' FROM backtests WHERE id=$1`, run).Scan(&missing)
		t.Fatal(state, missing)
	}
	settled := func() research.TradeValues {
		t.Helper()
		for deadline := time.Now().Add(30 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
			got := call("GET", path+"trade-values", nil, 200)
			switch got["state"] {
			case "ready":
				raw, _ := json.Marshal(got["values"])
				var v research.TradeValues
				if err := json.Unmarshal(raw, &v); err != nil {
					t.Fatal(err)
				}
				return v
			case "working":
				if got["done"].(float64) > got["total"].(float64) {
					t.Fatal(got)
				}
			default:
				t.Fatal(got)
			}
		}
		t.Fatal("not worked out")
		return research.TradeValues{}
	}
	values := settled()
	kept := func() (at time.Time) {
		t.Helper()
		if err := f.app.S.DB.QueryRow(ctx, `SELECT computed_at FROM backtest_trade_values WHERE run_id=$1`, run).Scan(&at); err != nil {
			t.Fatal(err)
		}
		return at
	}
	first := kept()

	// Each trade's own condition read the same number.
	analysis, err := research.AnalyzeBacktest(ctx, f.app.S, run)
	if err != nil || len(analysis.RoundTrips) < 6 || len(analysis.Open) == 0 {
		t.Fatal(err, len(analysis.RoundTrips), len(analysis.Open))
	}
	rows, err := f.app.S.DB.Query(ctx, `SELECT x->>'symbol',x->>'signal',x->'evidence' FROM backtest_steps s,jsonb_array_elements(s.trades) x WHERE s.run_id=$1`, run)
	if err != nil {
		t.Fatal(err)
	}
	trades := 0
	for rows.Next() {
		var symbol, signal string
		var evidence research.Explanation
		if err = rows.Scan(&symbol, &signal, &evidence); err != nil {
			t.Fatal(err)
		}
		read, _ := evidence.Left.(float64)
		got := values.Values[research.TradeValueKey(symbol, signal)]
		if len(got) != len(research.TradeValueFields) || got[0] == nil || math.Abs(*got[0]-read) > 1e-6 {
			t.Fatal(symbol, signal, evidence.Left, got)
		}
		trades++
	}
	if err = rows.Err(); err != nil || trades != 2*len(analysis.RoundTrips)+len(analysis.Open) {
		t.Fatal(err, trades)
	}
	if v := values.Values[research.TradeValueKey(analysis.Open[0].Symbol, "2026-10-28")]; values.Last != "2026-10-28" || len(v) == 0 || v[0] == nil {
		t.Fatal(values.Last, v)
	}

	// Kept: another look works nothing out. Again once the backtest has been
	// continued, by another version of the values, or a day after some were missing.
	settled()
	if !kept().Equal(first) {
		t.Fatal("worked out twice")
	}
	f.sql(t, `UPDATE backtest_trade_values SET run_mark='another',result='{}'`)
	if again := settled(); !reflect.DeepEqual(again, values) || kept().Equal(first) {
		t.Fatal("a continued backtest keeps the values it had")
	}
	f.sql(t, `UPDATE backtest_trade_values SET version='older',result='{}'`)
	if again := settled(); !reflect.DeepEqual(again, values) {
		t.Fatal("the values of an older version stay")
	}
	f.sql(t, `UPDATE backtest_trade_values SET computed_at=now()-interval '23 hours'`)
	recent := kept()
	settled()
	time.Sleep(200 * time.Millisecond)
	if !kept().Equal(recent) {
		t.Fatal("worked out again within a day")
	}
	f.sql(t, `UPDATE backtest_trade_values SET computed_at=now()-interval '25 hours'`)
	old := kept()
	if again := settled(); !reflect.DeepEqual(again, values) {
		t.Fatal("what is kept is shown meanwhile")
	}
	for deadline := time.Now().Add(20 * time.Second); kept().Equal(old); time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("missing values are never looked for again")
		}
	}

	// The file: the columns and the trips asked for, in their order.
	export := func(columns []string, trips []int, want int) *excelize.File {
		t.Helper()
		body, _ := json.Marshal(map[string]any{"columns": columns, "trips": trips})
		r, _ := http.NewRequest("POST", f.srv.URL+"/api/v1"+path+"trips-export", bytes.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("X-CSRF-Token", f.client.csrf)
		resp, err := f.client.client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != want {
			t.Fatal(resp.StatusCode, string(raw))
		}
		if want != 200 {
			return nil
		}
		if name := resp.Header.Get("Content-Disposition"); !strings.Contains(name, fmt.Sprintf(`filename="backtest-%d-trips.xlsx"`, run)) || !strings.Contains(name, "UTF-8''") || strings.Contains(name, "/") {
			t.Fatal(name)
		}
		book, err := excelize.OpenReader(bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		return book
	}
	last := len(analysis.RoundTrips) - 1
	book := export([]string{"return", "boll_position", "entry", "ma20_slope", "amount", "reason", "per"}, []int{last, 0}, 200)
	sheet, _ := book.GetRows("每趟交易", excelize.Options{RawCellValue: true})
	if len(sheet) != 3 || strings.Join(sheet[0], ",") != "代號,名稱,報酬率,布林位階・進場,布林位階・出場,進場日,進場訊號日,月線斜率・進場,月線斜率・出場,成交金額（億元）・進場,成交金額（億元）・出場,出場原因,本益比・進場,本益比・出場" {
		t.Fatal(sheet)
	}
	for n, i := range []int{last, 0} {
		trip := analysis.RoundTrips[i]
		in := values.Values[research.TradeValueKey(trip.Symbol, trip.Signal)]
		cells := sheet[n+1]
		if cells[0] != trip.Symbol || cells[5] != trip.Entry || cells[6] != trip.Signal || cells[11] != trip.Reason {
			t.Fatal(cells, trip)
		}
		var got float64
		fmt.Sscan(cells[3], &got)
		if math.Abs(got-*in[0]) > 1e-4 {
			t.Fatal(cells, *in[0])
		}
	}
	if shown, _ := book.GetCellValue("每趟交易", "H2"); !strings.HasSuffix(shown, "%") {
		t.Fatal("月線斜率 is a percentage", shown)
	}
	open, _ := book.GetRows("期末持倉", excelize.Options{RawCellValue: true})
	if len(open) != 1+len(analysis.Open) || !strings.HasPrefix(strings.Join(open[0], ","), "代號,名稱,進場日,進場訊號日,持有天數,成本價,最後價格,張數,未實現報酬,未實現損益,布林位階・進場,布林位階・最後一天,月線斜率・進場") {
		t.Fatal(open)
	}
	every := []string{"entry", "exit", "held_days", "prices", "shares", "return", "profit", "reason", "set"}
	export(append(every, research.TradeValueFields...), []int{0}, 200)
	export(nil, nil, 200)
	for _, bad := range [][]string{{"close"}, {"entry", "entry"}} {
		export(bad, []int{0}, 400)
	}
	for _, bad := range [][]int{{-1}, {last + 1}, {0, 0}} {
		export([]string{"entry"}, bad, 400)
	}
	for _, field := range research.TradeValueFields {
		if _, ok := tradeValueText[field]; !ok {
			t.Error("no heading for", field)
		}
	}
	if len(tradeValueText) != len(research.TradeValueFields) {
		t.Error("a heading for no field")
	}

	// The columns' arrangement is the member's.
	call("PUT", "/preferences/table-columns/backtest-trips", map[string]any{"columns": []map[string]any{{"key": "boll_position", "visible": true}}}, 200)

	// Who may not read the backtest gets neither; a shared one's readers do.
	f.sql(t, `UPDATE users SET role='member'`)
	f.sql(t, `INSERT INTO users(username,password_hash,display_name,status,role) VALUES('another','unused','another','active','member')`)
	f.sql(t, `UPDATE backtests SET user_id=(SELECT id FROM users WHERE username='another')`)
	call("GET", path+"trade-values", nil, 404)
	export([]string{"entry"}, []int{0}, 404)
	call("GET", "/backtests/999999/trade-values", nil, 404)
	f.sql(t, `UPDATE backtests SET shared_at=now()`)
	if shared := settled(); !reflect.DeepEqual(shared, values) {
		t.Fatal("a shared backtest's values")
	}

	// Deleted with the backtest.
	f.sql(t, `UPDATE backtests SET user_id=(SELECT id FROM users WHERE username<>'another' LIMIT 1),shared_at=NULL`)
	call("DELETE", fmt.Sprintf("/backtests/%d", run), nil, 200)
	if n := f.count(t, `SELECT count(*) FROM backtest_trade_values`); n != 0 {
		t.Fatal(n)
	}
}

func TestTradeValueWorkers(t *testing.T) {
	at := func(s string) time.Time {
		v, err := time.ParseInLocation("2006-01-02 15:04", s, realtime.Taipei)
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	for when, want := range map[string]int{"2026-12-31 10:00": 2, "2026-12-31 08:59": 4, "2026-12-31 14:00": 4, "2027-01-02 10:00": 4} {
		if got := tradeValueWorkers(at(when)); got != want {
			t.Error(when, got, want)
		}
	}
}
