package research

import (
	"context"
	"fmt"
	"slices"
	"testing"
)

// The days a template selects a stock are the days a screening of the range
// selects it, by the same scope: over stocks with a suspension, days of odd
// lots only, a listing within the range, a delisting, a change of market and
// a fund; by market, capital, watchlist, a list of stocks and the fund.
func TestScreenDaysAreThoseOfAScreening(t *testing.T) {
	s, _ := pooledStore(t)
	ctx := context.Background()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO users(id,username,password_hash,status,role) VALUES(1,'days','x','active','member')`)
	exec(`INSERT INTO watchlists(user_id,symbol) VALUES(1,'1002'),(1,'1008')`)
	start, end := "2025-06-02", "2025-12-31"
	dates, err := ScreenDates(ctx, s, start, end)
	if err != nil {
		t.Fatal(err)
	}
	above := Condition{Op: "gt", Left: Operand{Field: "close"}, Right: Operand{Field: "sma", Period: 20}}
	both := []string{"twse", "tpex"}
	definitions := map[string]ScreenDefinition{
		"finite":    {Markets: both, IncludeETF: true, Condition: above, Sort: Operand{Field: "amount"}},
		"recursive": {Markets: both, Condition: Condition{Op: "gt", Left: Operand{Field: "k"}, Right: Operand{Field: "d"}}, Sort: Operand{Field: "k"}},
		"one market": {Markets: []string{"tpex"}, Condition: Condition{Op: "and", Children: []Condition{above, {Op: "gt", Left: Operand{Field: "trust_net"}, Right: Operand{Value: 0.}}}},
			Sort: Operand{Field: "amount"}},
		"capital":     {Markets: both, CapitalTiers: []string{"small"}, Condition: above, SortCapital: true},
		"no capital":  {Markets: both, CapitalTiers: []string{"large"}, Condition: above, SortCapital: true},
		"watched":     {Markets: both, WatchOnly: true, Condition: above, Sort: Operand{Field: "amount"}},
		"some stocks": {Markets: both, Symbols: []string{"1001", "1006", "1007", "9999"}, Condition: above, Sort: Operand{Field: "amount"}},
	}
	selected := 0
	for name, d := range definitions {
		tx, err := s.DB.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		run, job, _, err := StartScreening(ctx, tx, ScreeningStart{User: 1, Requested: end, Dates: dates, Start: &start, End: &end, Definition: d, Version: EngineVersion})
		if err != nil {
			t.Fatal(name, err)
		}
		if _, err = tx.Exec(ctx, `UPDATE jobs SET state='running' WHERE id=$1`, job); err != nil {
			t.Fatal(err)
		}
		if err = tx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		if err = (ScreenWorker{S: s}).Step(ctx, job, run); err != nil {
			t.Fatal(name, err)
		}
		for _, symbol := range []string{"1001", "1002", "1003", "1004", "1005", "1006", "1007", "1008", "0099", "9999"} {
			var want []string
			if err = s.DB.QueryRow(ctx, `SELECT COALESCE(array_agg(date::text ORDER BY date),'{}') FROM screening_results WHERE run_id=$1 AND symbol=$2 AND status='matched'`, run, symbol).Scan(&want); err != nil {
				t.Fatal(err)
			}
			got, err := ScreenDays(ctx, s, d, symbol, start, end, 1)
			if err != nil {
				t.Fatal(name, symbol, err)
			}
			if !slices.Equal(got, want) {
				t.Errorf("%s %s: %v, the screening %v", name, symbol, got, want)
			}
			selected += len(got)
			// Part of the range says the same of its own days.
			part, err := ScreenDays(ctx, s, d, symbol, "2025-09-01", "2025-10-15", 1)
			if err != nil {
				t.Fatal(err)
			}
			if own := slices.DeleteFunc(slices.Clone(want), func(day string) bool { return day < "2025-09-01" || day > "2025-10-15" }); !slices.Equal(part, own) {
				t.Errorf("%s %s: in part %v, the screening %v", name, symbol, part, own)
			}
		}
	}
	if selected < 500 {
		t.Fatal("too few days to tell:", selected)
	}
	if days, err := ScreenDays(ctx, s, definitions["finite"], "1001", "2026-01-02", "2026-01-05", 1); err != nil || len(days) != 0 {
		t.Fatal("days without prices", days, err)
	}
	for _, d := range []ScreenDefinition{{Pine: &PineScreen{}}, {Condition: Condition{Op: PineText, Text: &TextRule{Script: fmt.Sprintf("%064d", 0), Match: "drawn"}}},
		{Condition: Condition{Op: "gt", Left: Operand{Field: "intraday_price", At: "10:00"}, Right: Operand{Value: 1.}}}} {
		if _, err := ScreenDays(ctx, s, d, "1001", start, end, 1); err == nil {
			t.Fatal("no days of", d)
		}
	}
}
