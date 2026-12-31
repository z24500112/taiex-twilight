package research

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"testing"
)

// A trade's values are those a screening of its day has, over stocks with a
// suspension, days of odd lots only, days without a trade, a day missing its
// price, a listing within the range, a delisting, a change of market and a
// fund; a signal that came within a day has the day before's.
func TestTradeValuesAreThoseOfAScreening(t *testing.T) {
	s, _ := pooledStore(t)
	ctx := context.Background()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO users(id,username,password_hash,status,role) VALUES(1,'values','x','active','member')`)
	exec(`INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockPER',symbol,date,'x',jsonb_build_object('PER',10+abs(hashtext(symbol||date))%20,'PBR',1.5,'dividend_yield',3),1 FROM prices WHERE symbol<>'0099'`)
	exec(`INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockMarketValue',symbol,date,'x',jsonb_build_object('market_value',50000000.*close),1 FROM prices WHERE close>0`)
	exec(`INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockMarginPurchaseShortSale',symbol,date,'x',jsonb_build_object('MarginPurchaseTodayBalance',500+abs(hashtext(symbol||date))%90,'MarginPurchaseYesterdayBalance',520,'ShortSaleTodayBalance',5,'ShortSaleYesterdayBalance',5),1 FROM prices`)
	// Weekly holdings, some weeks of them missing: the change of a week without
	// the one before it, and what is too old, are unknown.
	exec(`INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockHoldingSharesPer',i.symbol,w::date,l,jsonb_build_object('date',w::date,'HoldingSharesLevel',l,'people',1,'unit',
		CASE l WHEN 'total' THEN 1000000 ELSE 10000+abs(hashtext(i.symbol||w||l))%9000 END),1
		FROM instruments i CROSS JOIN generate_series('2025-01-03'::date,'2025-12-26','7 days') w CROSS JOIN unnest(ARRAY['400,001-600,000','600,001-800,000','800,001-1,000,000','more than 1,000,001','total']) l
		WHERE NOT (w BETWEEN '2025-07-11' AND '2025-07-31') AND w<>'2025-10-10'`)
	start, end := "2025-06-02", "2025-12-31"
	dates, err := ScreenDates(ctx, s, start, end)
	if err != nil {
		t.Fatal(err)
	}
	fields := Condition{Op: "and"}
	for _, field := range TradeValueFields {
		if f, ok := FieldByID(field); !ok || !f.Implemented || f.Position || f.Intraday {
			t.Fatal("not a field of a screening:", field)
		}
		fields.Children = append(fields.Children, Condition{Op: "gt", Left: Operand{Field: field}, Right: Operand{Value: 0.}})
	}
	d := ScreenDefinition{Markets: []string{"twse", "tpex"}, IncludeETF: true, Condition: fields, Sort: Operand{Field: "amount"}}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	run, job, _, err := StartScreening(ctx, tx, ScreeningStart{User: 1, Requested: end, Dates: dates, Start: &start, End: &end, Definition: d, Version: EngineVersion})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec(ctx, `UPDATE jobs SET state='running' WHERE id=$1`, job); err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err = (ScreenWorker{S: s}).Step(ctx, job, run); err != nil {
		t.Fatal(err)
	}
	screened := map[string][]*float64{}
	rows, err := s.DB.Query(ctx, `SELECT symbol||'|'||date,payload->'operands' FROM screening_results WHERE run_id=$1`, run)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var key string
		var raw []byte
		if err = rows.Scan(&key, &raw); err != nil {
			t.Fatal(err)
		}
		var operands []struct {
			Operand Operand `json:"operand"`
			Value   any     `json:"value"`
		}
		if err = json.Unmarshal(raw, &operands); err != nil {
			t.Fatal(err)
		}
		row := make([]*float64, len(TradeValueFields))
		for _, o := range operands {
			if k := slices.Index(TradeValueFields, o.Operand.Field); k >= 0 {
				if v, ok := num(o.Value); ok {
					row[k] = ptr(significant(v))
				}
			}
		}
		screened[key] = row
	}
	if err = rows.Err(); err != nil || len(screened) < 1000 {
		t.Fatal(err, len(screened))
	}

	// A round trip bought on each day and sold on the next, one decided
	// within its days, and one still held.
	a := BacktestAnalysis{Series: []AnalysisPoint{{Date: start}, {Date: "2025-12-30"}}}
	symbols := []string{"1001", "1002", "1003", "1004", "1005", "1006", "1007", "1008", "0099"}
	for n, symbol := range symbols {
		for i := n; i+1 < len(dates); i += 3 {
			a.RoundTrips = append(a.RoundTrips, RoundTrip{Symbol: symbol, Signal: dates[i], ExitSignal: dates[i+1]})
		}
		a.RoundTrips = append(a.RoundTrips, RoundTrip{Symbol: symbol, Signal: "2025-10-13T10:30", ExitSignal: "2025-10-15T13:20"})
	}
	a.Open = []OpenPosition{{Symbol: "1001", Signal: "2025-12-24"}}
	told := 0
	got, err := TradeValuesOf(ctx, s, a, 3, func(done, total int) {
		if told++; done != told || total != len(symbols) {
			t.Errorf("progress %d of %d, the %d. time", done, total, told)
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	if told != len(symbols) || got.Last != "2025-12-30" || !got.Blank || !slices.Equal(got.Fields, TradeValueFields) {
		t.Fatal(told, got.Last, got.Blank, got.Fields)
	}
	show := func(row []*float64) string { b, _ := json.Marshal(row); return string(b) }
	filled := make([]int, len(TradeValueFields))
	compare := func(symbol, signal, day string) {
		t.Helper()
		row, ok := got.Values[TradeValueKey(symbol, signal)]
		want := screened[symbol+"|"+day]
		if want == nil {
			want = make([]*float64, len(TradeValueFields))
		}
		if !ok || show(row) != show(want) {
			t.Errorf("%s %s: %s, the screening %s", symbol, signal, show(row), show(want))
		}
		for k, v := range row {
			if v != nil {
				filled[k]++
			}
		}
	}
	for _, trip := range a.RoundTrips {
		if len(trip.Signal) > 10 {
			compare(trip.Symbol, trip.Signal, "2025-10-10")
			compare(trip.Symbol, trip.ExitSignal, "2025-10-14")
			continue
		}
		compare(trip.Symbol, trip.Signal, trip.Signal)
		compare(trip.Symbol, trip.ExitSignal, trip.ExitSignal)
	}
	compare("1001", "2025-12-24", "2025-12-24")
	compare("1001", "2025-12-30", "2025-12-30")
	for k, field := range TradeValueFields[:11] {
		if filled[k] < 100 {
			t.Errorf("%s: %d values", field, filled[k])
		}
	}
	for _, field := range []string{"foreign_capital5", "trust_capital5", "trust_days", "revenue_yoy", "per", "market_value", "amount", "large_holder_change400", "large_holder_change1000", "margin_change"} {
		if n := filled[slices.Index(TradeValueFields, field)]; n < 100 {
			t.Errorf("%s: %d values", field, n)
		}
	}

	// Nothing traded, nothing to work out; a stopped one says so.
	if empty, err := TradeValuesOf(ctx, s, BacktestAnalysis{Series: a.Series}, 4, nil); err != nil || len(empty.Values) != 0 || empty.Blank {
		t.Fatal(empty, err)
	}
	stopped, stop := context.WithCancel(ctx)
	stop()
	if _, err := TradeValuesOf(stopped, s, a, 4, nil); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestSignalDay(t *testing.T) {
	days := []string{"2026-01-02", "2026-01-05", "2026-01-06"}
	for signal, want := range map[string]string{"2026-01-05": "2026-01-05", "2026-01-05T10:30": "2026-01-02", "2026-01-06T09:15": "2026-01-05", "2026-01-02T09:15": "", "": "", "x": ""} {
		if got := signalDay(days, signal); got != want {
			t.Error(fmt.Sprintf("%q", signal), got, want)
		}
	}
}
