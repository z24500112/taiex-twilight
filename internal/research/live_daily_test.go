package research

import (
	"context"
	"math"
	"testing"
	"time"

	"twstock/internal/analysis"
	"twstock/internal/industryflow"
	"twstock/internal/realtime"
)

// rowSource serves load from rows in memory: one stock's core rows, nothing else.
type rowSource struct{ rows []map[string]any }

func (r rowSource) screenStart(_ context.Context, _ string, end string, lookback int, _ bool, fallback string) (string, error) {
	n := 0
	for i := len(r.rows) - 1; i >= 0; i-- {
		row := r.rows[i]
		if text(row["date"]) > end || number(row["close"]) <= 0 {
			continue
		}
		if n == lookback {
			return text(row["date"]), nil
		}
		n++
	}
	return fallback, nil
}
func (r rowSource) marginDays(context.Context, string, string, string) (map[string]bool, error) {
	return nil, nil
}
func (r rowSource) lending(context.Context, string, string, string) (map[string]float64, error) {
	return nil, nil
}
func (r rowSource) brokerless(context.Context, string, string, string) (map[string]bool, error) {
	return nil, nil
}
func (r rowSource) unpublished(context.Context, string, string, string) (map[string]bool, error) {
	return nil, nil
}
func (r rowSource) coreRows(_ context.Context, _ Instrument, start, end string) ([]map[string]any, error) {
	out := []map[string]any{}
	for _, row := range r.rows {
		if d := text(row["date"]); d >= start && d <= end {
			copied := map[string]any{}
			for k, v := range row {
				copied[k] = v
			}
			out = append(out, copied)
		}
	}
	return out, nil
}
func (rowSource) foreignTrustRows(context.Context, string, string, string) ([]map[string]any, error) {
	return nil, nil
}
func (rowSource) valuationRows(context.Context, string, string, string) ([]map[string]any, error) {
	return nil, nil
}
func (rowSource) valuationOn(context.Context, string, string) (map[string]any, error) {
	return nil, nil
}
func (rowSource) industryPlaces(context.Context, string, string, string) (map[string]industryflow.Place, error) {
	return nil, nil
}
func (rowSource) branchDays(context.Context, string, string, string) (map[string]analysis.BranchDay, error) {
	return map[string]analysis.BranchDay{}, nil
}
func (rowSource) datasetRecords(context.Context, string, string, []string) ([]map[string]any, error) {
	return nil, nil
}
func (rowSource) instrumentEvents(context.Context, string) ([]map[string]any, error) { return nil, nil }
func (rowSource) publications(context.Context, string) ([]map[string]any, error)     { return nil, nil }
func (rowSource) holderWeeks(records []map[string]any) []analysis.HolderWeek {
	return holderWeeksOf(records)
}
func (rowSource) filings(context.Context, string) (*filings, error) { return newFilings(nil), nil }
func (rowSource) revenueMonths(context.Context) (map[string]bool, error) {
	return nil, nil
}
func (rowSource) indexCloses(context.Context, string, string) ([]indexClose, error) {
	return nil, nil
}

const liveTestDay = "2026-12-21"

// liveRows are 80 trading days before liveTestDay: a slow drift, then a quiet
// stretch closing at 100, with foreign flows of 1,000 shares a day times the
// day's number; and liveTestDay's calendar row without a price.
func liveRows() []map[string]any {
	rows := []map[string]any{}
	day := time.Date(2026, 12, 21, 0, 0, 0, 0, time.UTC)
	dates := []string{}
	for len(dates) < 80 {
		day = day.AddDate(0, 0, -1)
		if day.Weekday() == time.Saturday || day.Weekday() == time.Sunday {
			continue
		}
		dates = append([]string{day.Format("2006-01-02")}, dates...)
	}
	prev := 100.0
	for i, d := range dates {
		c := 100 + 3*math.Sin(float64(i)/5)
		rows = append(rows, map[string]any{"date": d, "open": prev, "high": math.Max(prev, c) + .5, "low": math.Min(prev, c) - .5, "close": c, "volume": 2e6 + float64(i)*1e4, "amount": c * 2e6, "change": c - prev, "market": "twse", "has_price": true, "confirmed_zero": false, "foreign_net": float64((i + 1) * 1000)})
		prev = c
	}
	return append(rows, map[string]any{"date": liveTestDay, "market": "twse", "has_price": false, "confirmed_zero": false})
}

func liveQuote(open, high, low, close float64, volume int64) *realtime.Quote {
	change := close - 100 - 3*math.Sin(79.0/5)
	amount := close * float64(volume)
	return &realtime.Quote{Symbol: "9999", TradingDate: liveTestDay, Open: &open, High: &high, Low: &low, Close: &close, Change: &change, TotalVolume: &volume, TotalAmount: &amount}
}

func liveDefinition(c Condition) ScreenDefinition {
	return ScreenDefinition{Markets: []string{"twse"}, Condition: c, Sort: Operand{Field: "amount"}, Descending: true}
}

var liveInstrument = Instrument{Symbol: "9999", Name: "測試", Market: "twse", Kind: "stock"}

func loadLive(t *testing.T, d ScreenDefinition, q *realtime.Quote) Input {
	t.Helper()
	input, err := load(context.Background(), nil, liveSource{rowSource{liveRows()}, liveTestDay, q}, d.Live().Research(), liveInstrument, liveTestDay, liveTestDay, true, EngineVersion)
	if err != nil {
		t.Fatal(err)
	}
	return input
}

func TestLiveTodayFields(t *testing.T) {
	for id, today := range map[string]bool{
		"close": true, "open": true, "volume_lots": true, "volume_ratio": true, "change_rate": true, "amplitude": true, "amount": true,
		"boll_upper": true, "boll_middle": true, "bandwidth": true, "bandwidth_lower": true, "sma": true, "k": true, "dif": true, "boll_bull_horn": true,
		"foreign_net": false, "trust_net_lots5": false, "margin_balance": false, "per": false, "revenue": false, "disposition": false, "taiex_close": false,
		"intraday_price": false, "position_return": false,
	} {
		if _, ok := FieldByID(id); !ok {
			t.Fatalf("no field %s", id)
		}
		if LiveToday(id) != today {
			t.Errorf("LiveToday(%s) = %v", id, !today)
		}
	}
	d := liveDefinition(Condition{Op: "and", Children: []Condition{
		{Op: "gt", Left: Operand{Field: "close"}, Right: Operand{Field: "boll_upper"}},
		{Op: "gt", Left: Operand{Field: "foreign_net", Window: 5, Aggregate: "sum"}, Right: Operand{Value: 0.}},
		{Op: "gt", Left: Operand{Field: "intraday_change", At: IntradayLatest}, Right: Operand{Value: 0.}},
	}})
	live := d.Live().Condition.Children
	if live[0].Left.Lag != 0 || live[0].Right.Lag != 0 || live[1].Left.Lag != 1 || live[2].Left.Lag != 0 {
		t.Fatalf("shifted = %+v", live)
	}
	if d.Condition.Children[1].Left.Lag != 0 {
		t.Fatal("Live changed the saved definition")
	}
}

// Today's indicators are those of the history with today's bar appended, as
// an official day would give them.
func TestLiveBarRecomputesIndicators(t *testing.T) {
	d := liveDefinition(Condition{Op: "gt", Left: Operand{Field: "close"}, Right: Operand{Field: "boll_upper"}})
	q := liveQuote(101, 109, 100.5, 108, 3_500_000)
	live := loadLive(t, d, q)
	rows := liveRows()
	last := rows[len(rows)-1]
	LiveRow(last, q)
	last["source"] = "official"
	official, err := load(context.Background(), nil, rowSource{rows}, d.Live().Research(), liveInstrument, liveTestDay, liveTestDay, true, EngineVersion)
	if err != nil {
		t.Fatal(err)
	}
	a, b := live.Daily[len(live.Daily)-1], official.Daily[len(official.Daily)-1]
	if a.Date != liveTestDay || a.Gap || a.Close != 108 {
		t.Fatalf("today = %+v", a)
	}
	for _, key := range []string{"close", "boll_upper", "boll_middle", "boll_lower", "bandwidth", "volume_lots", "change_rate"} {
		if a.Values[key] == nil || a.Values[key] != b.Values[key] {
			t.Errorf("%s: live %v official %v", key, a.Values[key], b.Values[key])
		}
	}
	// And it differs from yesterday's band, which the 快速選股 live mode reads.
	if a.Values["boll_upper"] == live.Daily[len(live.Daily)-2].Values["boll_upper"] {
		t.Fatal("today's band is yesterday's")
	}
}

func TestLiveEvaluateCrossAndPreviousDayChips(t *testing.T) {
	cross := Condition{Op: "cross_up", Left: Operand{Field: "close"}, Right: Operand{Field: "boll_upper"}}
	chips := Condition{Op: "gt", Left: Operand{Field: "foreign_net", Window: 5, Aggregate: "sum"}, Right: Operand{Value: 0.}}
	d := liveDefinition(Condition{Op: "and", Children: []Condition{cross, chips}})
	input := loadLive(t, d, liveQuote(101, 109, 100.5, 108, 3_500_000))
	n := len(input.Daily)
	if prev := input.Daily[n-2]; prev.Close > number(prev.Values["boll_upper"]) {
		t.Fatalf("yesterday closed above its band: %v > %v", prev.Close, prev.Values["boll_upper"])
	}
	r := LiveEvaluate(d, input, liveTestDay, nil, nil)
	if r["status"] != "matched" {
		t.Fatalf("status %v, missing %v", r["status"], r["missing"])
	}
	// The five days to yesterday: days 76..80 of liveRows, 1,000 shares times the day.
	operands := r["operands"].([]map[string]any)
	var sum any
	for _, o := range operands {
		if o["operand"].(Operand).Field == "foreign_net" {
			sum = o["value"]
			if o["operand"].(Operand).Lag != 0 {
				t.Fatalf("result shows the shifted operand %+v", o["operand"])
			}
		}
	}
	if sum != float64((76+77+78+79+80)*1000) {
		t.Fatalf("5-day foreign sum = %v", sum)
	}
	if r["close"] != 108.0 || r["algorithm"] != LiveDailyAlgorithm {
		t.Fatalf("result = %v %v", r["close"], r["algorithm"])
	}
	// A price that stays inside the band does not cross.
	inside := loadLive(t, d, liveQuote(101, 101.5, 100.5, 101, 3_500_000))
	if r := LiveEvaluate(d, inside, liveTestDay, nil, nil); r["status"] != "unmatched" {
		t.Fatalf("inside band: %v %v", r["status"], r["missing"])
	}
}

func TestLiveEvaluateWithoutTradeIsUnknown(t *testing.T) {
	d := liveDefinition(Condition{Op: "gt", Left: Operand{Field: "close"}, Right: Operand{Field: "boll_upper"}})
	zero := int64(0)
	q := liveQuote(101, 101, 101, 101, 0)
	q.TotalVolume = &zero
	for _, quote := range []*realtime.Quote{nil, q} {
		input := loadLive(t, d, quote)
		if last := input.Daily[len(input.Daily)-1]; last.Date != liveTestDay || !last.Gap {
			t.Fatalf("today without a trade = %+v", last)
		}
		if r := LiveEvaluate(d, input, liveTestDay, nil, nil); r["status"] != "unknown" {
			t.Fatalf("no trade: %v", r["status"])
		}
	}
}

func TestLiveEvaluateReadsIntradayValues(t *testing.T) {
	d := liveDefinition(Condition{Op: "gt", Left: Operand{Field: "intraday_volume_lots", At: IntradayLatest}, Right: Operand{Value: 1000.}})
	input := loadLive(t, d, liveQuote(101, 109, 100.5, 108, 3_500_000))
	r := LiveEvaluate(d, input, liveTestDay, map[string]any{"intraday_volume_lots@latest": 3500.}, nil)
	if r["status"] != "matched" {
		t.Fatalf("status %v %v", r["status"], r["missing"])
	}
	if len(IntradayOperands(d)) != 1 {
		t.Fatal("IntradayOperands")
	}
}

func TestLiveLoadKeyAndValidate(t *testing.T) {
	a := liveDefinition(Condition{Op: "gt", Left: Operand{Field: "close"}, Right: Operand{Field: "boll_upper"}})
	b := liveDefinition(Condition{Op: "lt", Left: Operand{Field: "close"}, Right: Operand{Field: "boll_upper"}})
	c := liveDefinition(Condition{Op: "gt", Left: Operand{Field: "foreign_net"}, Right: Operand{Value: 0.}})
	if LiveLoadKey(a) != LiveLoadKey(b) || LiveLoadKey(a) == LiveLoadKey(c) {
		t.Fatalf("keys %q %q %q", LiveLoadKey(a), LiveLoadKey(b), LiveLoadKey(c))
	}
	if err := a.ValidateLive(); err != nil {
		t.Fatal(err)
	}
	a.Pine = &PineScreen{ScriptID: 1, Timeframe: "1D", Bars: 500}
	if a.ValidateLive() == nil {
		t.Fatal("a Pine rule validated")
	}
}
