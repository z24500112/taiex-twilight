package research

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"math/rand/v2"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"twstock/internal/store"
)

func pooledStore(t *testing.T) (*store.Store, []Instrument) {
	s := intradayStore(t)
	ctx := context.Background()
	seedPoolStocks(func(sql string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	})
	stocks, err := ScreenUniverse(ctx, s.DB, ScreenDefinition{Markets: []string{"twse", "tpex"}, IncludeETF: true}, "2025-10-15", 0, nil)
	if err != nil || len(stocks) < 8 {
		t.Fatal(err, len(stocks))
	}
	return s, stocks
}

// The days of a screening share the rows they are read from (cachedRows), so
// load may write on none of them.
func TestLoadLeavesItsRowsAsTheyWere(t *testing.T) {
	s, stocks := pooledStore(t)
	ctx := context.Background()
	c := Condition{Op: "and"}
	for _, f := range Fields {
		if !f.Position && !f.Intraday {
			c.Children = append(c.Children, Condition{Op: "gt", Left: Operand{Field: f.ID}, Right: Operand{Value: 0.}})
		}
	}
	d := ScreenDefinition{Condition: c, Sort: Operand{Field: "close"}}
	for _, inst := range stocks {
		cache := newScreenCache(s, inst.Symbol, "2025-10-17")
		kept := func() string {
			rows := []any{cache.filed.days.rows, fmt.Sprint(cache.filed.evidence)}
			for _, c := range []*cachedRows{cache.core, cache.foreign, cache.valued, cache.records, cache.events} {
				if c != nil {
					rows = append(rows, c.rows)
				}
			}
			b, err := json.Marshal(rows)
			if err != nil {
				t.Fatal(err)
			}
			return string(b)
		}
		before := ""
		for n, date := range []string{"2025-10-14", "2025-10-14", "2025-10-15", "2025-10-17"} {
			in, err := cache.load(ctx, d.Research(), inst, date, EngineVersion)
			if err != nil {
				t.Fatal(err)
			}
			if n == 0 {
				before = kept()
			}
			ScreenEvaluate(d, in, date)
			if kept() != before {
				t.Fatal("the rows were written on", inst.Symbol, date)
			}
		}
		if len(cache.core.rows) == 0 {
			t.Fatal(inst.Symbol, "has no rows")
		}
	}
}

// A day screened works out of the days before it only what the condition
// reads of them (wanted): the result is the one of all of it. A load of two
// days wants everything, and its window is the last day's.
func TestTheDaysBeforeAreReadAsBefore(t *testing.T) {
	s, stocks := pooledStore(t)
	ctx := context.Background()
	fields := []Field{}
	for _, f := range Fields {
		if !f.Position && !f.Intraday && ScreenLookback(Definition{Entry: Condition{Op: "gt", Left: Operand{Field: f.ID}}}) > 0 {
			fields = append(fields, f)
		}
	}
	rng := rand.New(rand.NewPCG(5, 12))
	operand := func() Operand {
		o := Operand{Field: fields[rng.IntN(len(fields))].ID, Lag: max(0, rng.IntN(8)-4)}
		if o.Field == "sma" || o.Field == "bias" || o.Field == "volume_ratio_pct" {
			o.Period = []int{0, 5, 33, 60}[rng.IntN(4)]
		}
		if rng.IntN(4) == 0 {
			o.Aggregate, o.Window = []string{"min", "max", "sum", "mean"}[rng.IntN(4)], 2+rng.IntN(6)
		}
		return o
	}
	days := []string{"2025-07-15", "2025-08-20", "2025-09-18", "2025-10-15"}
	compared := 0
	for n := range 160 {
		c := Condition{Op: []string{"and", "or"}[rng.IntN(2)]}
		for range 1 + rng.IntN(3) {
			leaf := Condition{Op: []string{"gt", "lte", "cross_up", "cross_down"}[rng.IntN(4)], Left: operand(), Right: operand()}
			switch rng.IntN(6) {
			case 0:
				leaf = Condition{Op: "count", Window: 4, Count: 2, Children: []Condition{leaf}}
			case 1:
				leaf = Condition{Op: "not", Children: []Condition{leaf}}
			}
			c.Children = append(c.Children, leaf)
		}
		if n < len(fields) {
			// Every field alone as well.
			c = Condition{Op: "gt", Left: Operand{Field: fields[n].ID, Lag: 1}, Right: Operand{Value: 0.}}
		}
		d := ScreenDefinition{Condition: c, Sort: operand()}
		d.Sort.Lag, d.Sort.Aggregate, d.Sort.Window = 0, "", 0
		definition := d.Research()
		inst, date := stocks[rng.IntN(len(stocks))], days[rng.IntN(len(days))]
		one, err := LoadScreen(ctx, s, definition, inst, date)
		if err != nil {
			t.Fatal(err)
		}
		day, _ := time.Parse("2006-01-02", date)
		whole, err := load(ctx, s, dbSource{s}, definition, inst, day.AddDate(0, 0, -1).Format("2006-01-02"), date, true, EngineVersion)
		if err != nil {
			t.Fatal(err)
		}
		if a, b := payloadOf(d, whole, date), payloadOf(d, one, date); a != b {
			text, _ := json.Marshal(d.Condition)
			t.Fatalf("%s %s %s: %s", text, inst.Symbol, date, jsonDifference([]byte(a), []byte(b)))
		}
		compared++
	}
	if compared < 160 {
		t.Fatal(compared)
	}
}

func payloadOf(d ScreenDefinition, in Input, date string) string {
	p := ScreenEvaluate(d, in, date)
	delete(p, "evaluated_at")
	// A fund's missing fields are listed in no order.
	if missing, ok := p["missing"].([]string); ok {
		slices.Sort(missing)
	}
	b, _ := json.Marshal(p)
	return string(b)
}

// What the reports said by the end of a day rests on the day alone, whatever
// days are asked with it and in whatever order.
func TestAnnouncementsOfADayStandAlone(t *testing.T) {
	rows := []map[string]any{}
	for i, month := range []string{"2025-10", "2025-11", "2025-12", "2026-01", "2026-10", "2026-11", "2026-12"} {
		var y, m int
		fmt.Sscanf(month, "%d-%d", &y, &m)
		at := fmt.Sprintf("%04d-%02d-10T00:00:00+08:00", y+m/12, m%12+1)
		rows = append(rows, map[string]any{"dataset": "TaiwanStockMonthRevenue", "date": month + "-01", "available_at": at, "payload": map[string]any{"revenue_year": float64(y), "revenue_month": float64(m), "revenue": float64(100 + 10*i)}})
	}
	rows = append(rows, map[string]any{"dataset": "TaiwanStockFinancialStatements", "date": "2026-09-30", "available_at": "2026-11-14T00:00:00+08:00", "payload": map[string]any{"type": "EPS", "value": 3.5}},
		map[string]any{"dataset": "TaiwanStockFinancialStatements", "date": "2026-06-30", "available_at": "不詳", "payload": map[string]any{"type": "EPS", "value": 9.9}})
	slices.SortStableFunc(rows, func(a, b map[string]any) int {
		return strings.Compare(text(a["available_at"]), text(b["available_at"]))
	})
	days := []string{"2025-11-09", "2025-11-10", "2026-02-10", "2026-11-09", "2026-11-10", "2026-11-14", "2026-12-10"}
	alone := map[string]map[string]any{}
	for _, day := range days {
		alone[day] = maps.Clone(newAnnouncements(rows).on(day))
	}
	if len(alone[days[0]]) != 0 || alone["2025-11-10"]["revenue"] != 100. || alone["2026-11-10"]["revenue_yoy"] == nil || alone["2026-11-10"]["eps"] != nil || alone["2026-11-14"]["eps"] != 3.5 {
		t.Fatal(alone)
	}
	back := slices.Clone(days)
	slices.Reverse(back)
	for _, order := range [][]string{days, back, {days[3], days[1], days[6], days[1], days[3]}} {
		a := newAnnouncements(rows)
		for _, day := range order {
			if got := a.on(day); !reflect.DeepEqual(got, alone[day]) {
				t.Fatal(order, day, got, alone[day])
			}
		}
	}
}
