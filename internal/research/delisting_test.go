package research

import (
	"testing"
	"time"
)

// delistedSeries is 60 trading days of a stock and of one delisted on its
// 51st: its last trade the day before, and on its delisting day the row
// without a price the loader gives (coreRowsSQL runs to delisted_on), marked
// terminated; no rows after.
func delistedSeries() ([]Bar, []Bar) {
	kept, gone := []Bar{}, []Bar{}
	day := time.Date(2026, 3, 2, 0, 0, 0, 0, time.UTC)
	for i := 0; i < 60; i++ {
		for day.Weekday() == time.Saturday || day.Weekday() == time.Sunday {
			day = day.AddDate(0, 0, 1)
		}
		date := day.Format("2006-01-02")
		day = day.AddDate(0, 0, 1)
		kept = append(kept, testBar(date, 100+float64(i%5)))
		switch {
		case i < 50:
			b := testBar(date, 30+float64(i%3))
			b.Symbol = "6806"
			b.Values["terminated"] = false
			gone = append(gone, b)
		case i == 50:
			gone = append(gone, Bar{Key: date, Date: date, Symbol: "6806", Market: "twse", Kind: "stock", Gap: true, MissingPriceRow: true,
				Values: map[string]any{"terminated": true}})
		}
	}
	return kept, gone
}

// runDelisting steps the days from the 41st on, the warm-up behind them,
// with 6806 held when held is set.
func runDelisting(t *testing.T, delistingDays, held bool) (Portfolio, map[string]int) {
	t.Helper()
	d := suspensionDefinition()
	d.MaxPositions = 1
	kept, gone := delistedSeries()
	Technical(kept, d)
	Technical(gone, d)
	p := NewPortfolio(d)
	p.SuspensionWindows, p.UntradedDays, p.DelistingDays = true, true, delistingDays
	if held {
		p.Positions["6806"] = Position{Symbol: "6806", Shares: 1000, EntryPrice: 30, LastPrice: 30, Cost: 30000}
		p.Cash -= 30000
	}
	input := map[string]Input{"2330": {Daily: kept}, "6806": {Daily: gone}}
	diagnostics := []Diagnostic{}
	for _, b := range kept[40:] {
		s := DailyStep(&p, d, input, b.Date)
		diagnostics = append(diagnostics, s.Diagnostics...)
		if p.Failed {
			break
		}
	}
	return p, codes(diagnostics)
}

// research-v16 stops on a stock's delisting day as on a day of missing
// data; research-v17 goes on to the end.
func TestDelistingDayIsNotMissingData(t *testing.T) {
	kept, _ := delistedSeries()
	p, got := runDelisting(t, false, false)
	if !p.Failed || got["daily_gap"] != 1 || p.Last != kept[50].Date {
		t.Fatal("research-v16", p.Failed, p.Last, got)
	}
	q, got := runDelisting(t, true, false)
	if q.Failed || got["daily_gap"] != 0 || q.Last != kept[59].Date {
		t.Fatal("research-v17", q.Failed, q.Last, got)
	}
}

// A stock held on its delisting day stays held at its last close to the end,
// said once; it never sells, and its slot stays taken.
func TestDelistedStockStaysAtItsLastClose(t *testing.T) {
	kept, gone := delistedSeries()
	p, got := runDelisting(t, true, true)
	pos, held := p.Positions["6806"]
	if p.Failed || p.Last != kept[59].Date || got["delisted_held"] != 1 || !held {
		t.Fatal(p.Failed, p.Last, got, held)
	}
	if pos.Shares != 1000 || pos.LastPrice != gone[49].Close {
		t.Fatal("the position", pos)
	}
	if _, bought := p.Positions["2330"]; bought {
		t.Fatal("the delisted stock should keep its slot")
	}
}

// Only research-v17 takes the delisting day for the end of a stock's trading.
func TestDelistingDaysVersion(t *testing.T) {
	if !delistingDays(EngineVersion) || delistingDays(HoldAddEngineVersion) || !holdAndAdd(HoldAddEngineVersion) || !screenedPool(EngineVersion) || !p2Horns(EngineVersion) || !supportedEngine(EngineVersion) {
		t.Fatal("the versions")
	}
}
