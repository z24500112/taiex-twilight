package realtime

import (
	"testing"
	"time"
)

func at(s string) time.Time {
	t, e := ParseTime("2026-11-04 " + s)
	if e != nil {
		panic(e)
	}
	return t
}

func TestIndicatorWarmupTradingGaps(t *testing.T) {
	parse := func(s string) time.Time {
		x, e := ParseTime(s)
		if e != nil {
			t.Fatal(e)
		}
		return x
	}
	for _, interval := range []int{1, 5, 10, 15, 30, 60} {
		makeBars := func() []Bar {
			return []Bar{
				{Date: "2026-11-06", Start: parse("2026-11-06 13:30:00"), End: parse("2026-11-06 13:31:00"), Session: "regular"},
				{Date: "2026-11-09", Start: parse("2026-11-09 09:00:00"), End: parse("2026-11-09 09:00:00").Add(time.Duration(interval) * time.Minute), Session: "regular"},
			}
		}
		bars := makeBars()
		MarkHistoryGaps(bars, []string{"2026-11-06", "2026-11-09"}, "twse")
		if bars[1].GapBefore {
			t.Fatal("normal weekend reset warmup", interval)
		}
		bars = makeBars()
		MarkHistoryGaps(bars, []string{"2026-11-06", "2026-11-07", "2026-11-09"}, "twse")
		if !bars[1].GapBefore {
			t.Fatal("unobserved trading day was joined", interval)
		}
		bars = makeBars()
		bars[0].End = parse("2026-11-06 12:01:00")
		MarkHistoryGaps(bars, nil, "twse")
		if !bars[1].GapBefore {
			t.Fatal("truncated previous session was joined", interval)
		}
	}
}

func TestOfficialClosingAuctionIsNotAnOutage(t *testing.T) {
	for _, market := range []string{"twse", "tpex"} {
		for _, closeTime := range []string{"13:30:00", "13:33:00"} {
			rows := []Bar{}
			for i := 0; i < 265; i++ {
				v := int64(1000)
				rows = append(rows, Bar{Start: at("09:00:00").Add(time.Duration(i) * time.Minute), Date: "2026-11-04", Session: "regular", Source: "official", Open: 100, High: 101, Low: 99, Close: 100, Volume: &v})
			}
			v := int64(5000)
			rows = append(rows, Bar{Start: at(closeTime), Date: "2026-11-04", Session: "regular", Source: "official", Open: 101, High: 101, Low: 101, Close: 101, Volume: &v})
			for _, interval := range []int{1, 5, 10, 15, 30, 60} {
				bars := AggregateMarket(rows, interval, at("16:00:00"), market)
				MarkHistoryGaps(bars, []string{"2026-11-04"}, market)
				var volume int64
				for _, b := range bars {
					if b.Missing || b.GapBefore {
						t.Fatalf("normal auction treated as outage %s %s %d %+v", market, closeTime, interval, b)
					}
					volume += *b.Volume
				}
				if volume != 270000 {
					t.Fatal("invented volume", volume)
				}
			}
			broken := append([]Bar{}, rows[:264]...)
			broken = append(broken, rows[len(rows)-1])
			bars := AggregateMarket(broken, 60, at("16:00:00"), market)
			if !bars[len(bars)-1].Missing {
				t.Fatal("13:24 missing print incorrectly excused")
			}
		}
	}
}

func TestContinuousMarketCandlesStopBeforeTheClosingAuction(t *testing.T) {
	date := "2026-11-04"
	marketAt := func(string) string { return "twse" }
	for _, interval := range []int{1, 5, 10, 15, 30, 60} {
		var rows []Bar
		volume := int64(1)
		for stamp := at("09:00:00"); stamp.Before(at("13:25:00")); stamp = stamp.Add(time.Minute) {
			rows = append(rows, Bar{Date: date, Start: stamp, Session: "regular", Source: "official", Close: 100, Volume: &volume})
		}
		for _, stamp := range []string{"13:30:00", "13:33:00"} {
			rows = append(rows, Bar{Date: date, Start: at(stamp), Session: "regular", Source: "official", Close: 105, Volume: &volume})
		}
		rows = append(rows, Bar{Date: date, Start: at("14:30:00"), Session: "afterhours", Source: "official", Close: 105, Volume: &volume})
		bars := AggregateContinuousMarket(rows, interval, at("16:00:00"), marketAt, []string{date})
		regular, afterhours := bars[:len(bars)-1], bars[len(bars)-1]
		last := regular[len(regular)-1]
		if last.Close != 100 || !last.End.Equal(at("13:25:00")) || last.Forming || last.Missing || last.GapBefore {
			t.Fatalf("%d minute continuous close: %+v", interval, last)
		}
		var total int64
		for _, bar := range regular {
			total += *bar.Volume
		}
		if total != 265 || afterhours.Session != "afterhours" || afterhours.Close != 105 {
			t.Fatalf("%d minute wrong trading scope: volume %d, after-hours %+v", interval, total, afterhours)
		}
	}
}

func TestOfficialMinuteEvidenceStopsAtVerifiedBoundary(t *testing.T) {
	const date = "2026-11-04"
	volume := int64(1000)
	until := at("09:15:00")
	bar := func(stamp string) Bar {
		return Bar{Date: date, Start: at(stamp), Session: "regular", Source: "official", VerifiedUntil: &until,
			Open: 100, High: 100, Low: 100, Close: 100, Volume: &volume}
	}
	venue := func(string) string { return "tpex" }
	rows := []Bar{bar("09:02:00"), bar("09:12:00"), bar("09:17:00")}
	bars := AggregateContinuousMarket(rows, 5, at("16:00:00"), venue, []string{date})
	if len(bars) != 3 || !bars[1].Start.Equal(at("09:10:00")) {
		t.Fatal("invented an empty candle", bars)
	}
	for i, b := range bars {
		if *b.Volume != volume || b.Missing != (i == 2) || b.GapBefore {
			t.Fatalf("bucket %d: %+v", i, b)
		}
	}
	for _, source := range []string{"sampled", "official"} {
		r := bar("09:02:00")
		r.Source = source
		r.Missing = true
		if !AggregateMarket([]Bar{r}, 5, at("16:00:00"), "tpex")[0].Missing {
			t.Fatal("erased missing source data")
		}
		r.Missing = false
		if source == "sampled" && !AggregateMarket([]Bar{r}, 5, at("16:00:00"), "tpex")[0].Missing {
			t.Fatal("certified sampling gaps")
		}
		r.Volume = nil
		if !AggregateMarket([]Bar{r}, 5, at("16:00:00"), "tpex")[0].Missing {
			t.Fatal("invented unknown volume")
		}
	}
	if !AggregateMarket(rows, 5, at("16:00:00"), "emerging")[0].Missing {
		t.Fatal("used listed-session evidence for another venue")
	}
	wrongDay := until.AddDate(0, 0, 1)
	rows[0].VerifiedUntil = &wrongDay
	if !AggregateMarket(rows, 5, at("16:00:00"), "tpex")[0].Missing {
		t.Fatal("used another day's evidence")
	}
}

func TestSampledQuotesAndTradesOnContinuousChart(t *testing.T) {
	const date = "2026-11-04"
	start := at("09:00:00")
	zero, trade := int64(0), int64(1000)
	venue := func(string) string { return "twse" }
	var rows []Bar
	for minute := 0; minute < 20; minute++ {
		price := float64(80 + minute)
		bar := Bar{Start: start.Add(time.Duration(minute) * time.Minute), Date: date, Session: "regular",
			Source: "sampled", Open: price, High: price, Low: price, Close: price, Volume: &zero, Observations: 6}
		if minute == 7 || minute == 15 {
			bar.Open, bar.High, bar.Low, bar.Close = price, price+2, price-1, price+1
			bar.Volume = &trade
		}
		rows = append(rows, bar)
	}
	aggregate := func(input []Bar, n int) []Bar {
		return AggregateContinuousMarket(input, n, at("16:00:00"), venue, []string{date})
	}
	for _, interval := range []int{1, 5} {
		bars := aggregate(rows, interval)
		if len(bars) != 2 || !bars[0].Start.Equal(Bucket(rows[7].Start, interval, "regular")) ||
			bars[0].Open != 87 || bars[0].High != 89 || bars[0].Low != 86 || bars[0].Close != 88 ||
			*bars[0].Volume != trade || bars[0].Missing || bars[1].Missing || bars[1].GapBefore ||
			bars[0].Change != nil || bars[1].Change == nil || *bars[1].Change != 8 {
			t.Fatalf("%dm traded candles %+v", interval, bars)
		}
	}
	if all := AggregateMarket(rows, 1, at("16:00:00"), "twse"); len(all) != len(rows) {
		t.Fatalf("quote chart lost %d sampled minutes", len(rows)-len(all))
	}
	// A genuinely unobserved minute in a silent bucket still interrupts history.
	disconnected := append(append([]Bar{}, rows[:12]...), rows[13:]...)
	if bars := aggregate(disconnected, 5); len(bars) != 2 || !bars[1].GapBefore {
		t.Fatalf("missing minute hidden by quote-only bucket %+v", bars)
	}
	uncertain := []Bar{rows[0], rows[1], rows[2], rows[3]}
	uncertain[0].Volume = nil
	uncertain[1].Missing = true
	uncertain[2].High++
	uncertain[3].Source = "official"
	if bars := aggregate(uncertain, 1); len(bars) != len(uncertain) || !bars[0].Missing || !bars[1].Missing {
		t.Fatalf("unknown volume, conflicting prices or exchange rows changed %+v", bars)
	}
	if bars := AggregateContinuousMarket(rows, 1, at("16:00:00"), func(string) string { return "emerging" }, nil); len(bars) != len(rows) {
		t.Fatal("changed the emerging-stock schedule")
	}
}

func TestOfficialMinuteEvidenceAcrossSessions(t *testing.T) {
	first, next := "2026-11-04", "2026-11-06"
	prevLimit, nextLimit := at("13:25:00"), at("09:05:00").AddDate(0, 0, 2)
	bars := []Bar{
		{Date: first, Start: at("13:20:00"), End: at("13:21:00"), Source: "official", Session: "regular", VerifiedUntil: &prevLimit},
		{Date: next, Start: nextLimit, End: nextLimit.Add(time.Minute), Source: "official", Session: "regular", VerifiedUntil: &nextLimit},
	}
	market := func(string) string { return "twse" }
	markHistoryGaps(bars, []string{first, next}, market, true)
	if bars[1].GapBefore {
		t.Fatal("verified close and next opening broke the history")
	}
	markHistoryGaps(bars, []string{first, "2026-11-05", next}, market, true)
	if !bars[1].GapBefore {
		t.Fatal("verified minute evidence excused an absent trading day")
	}
	markHistoryGaps(bars, []string{first, next}, market, false)
	if !bars[1].GapBefore {
		t.Fatal("continuous volume evidence certified a missing auction print")
	}
	bars[0].VerifiedUntil = nil
	markHistoryGaps(bars, []string{first, next}, market, true)
	if !bars[1].GapBefore {
		t.Fatal("next day evidence certified the previous session")
	}
}

func TestIntervalsOHLCAndVolume(t *testing.T) {
	for _, n := range []int{1, 5, 10, 15, 30, 60} {
		rows := []Bar{}
		for i := 0; i < 120; i++ {
			v := int64(i + 1)
			x := float64(100 + i)
			rows = append(rows, Bar{Start: at("09:00:00").Add(time.Duration(i) * time.Minute), Date: "2026-11-04", Session: "regular", Open: x, High: x + 2, Low: x - 1, Close: x + 1, Volume: &v, Source: "official"})
		}
		bars := Aggregate(rows, n, at("16:00:00"))
		if len(bars) != 120/n {
			t.Fatalf("interval %d len %d", n, len(bars))
		}
		b := bars[0]
		want := int64(n * (n + 1) / 2)
		if b.Open != 100 || b.High != float64(101+n) || b.Low != 99 || b.Close != float64(100+n) || b.Volume == nil || *b.Volume != want || b.Forming {
			t.Fatalf("%d: %+v", n, b)
		}
	}
}
func TestGapsSessionsAndSourceIsolation(t *testing.T) {
	v := int64(1)
	rows := []Bar{{Start: at("09:03:00"), Session: "regular", Source: "sampled", Close: 100, Volume: &v}, {Start: at("09:04:00"), Session: "regular", Source: "sampled", Close: 101, Volume: &v}}
	if !Aggregate(rows, 5, at("16:00:00"))[0].Missing {
		t.Fatal("missing beginning of interval was lost")
	}
	rows[1].Start = at("09:06:00")
	rows[0].Start = at("09:00:00")
	if !Aggregate(rows, 10, at("16:00:00"))[0].Missing {
		t.Fatal("gap lost")
	}
	rows[1].Source = "official"
	rows[1].Start = at("09:01:00")
	if len(Aggregate(rows, 5, at("16:00:00"))) != 2 {
		t.Fatal("sources mixed")
	}
	if Session(at("13:33:00"), "twse") != "regular" || Session(at("14:30:00"), "twse") != "afterhours" || Session(at("14:30:00"), "emerging") != "regular" {
		t.Fatal("session classification")
	}
	if InSession(at("13:45:00"), "twse") || !InSession(at("14:45:00"), "emerging") {
		t.Fatal("session schedule")
	}
	if ValidInterval(3) {
		t.Fatal("invalid interval accepted")
	}
}
func TestSnapshotUnitsAndVolumeGaps(t *testing.T) {
	r := map[string]any{"stock_id": "0050", "date": "2026-11-04 09:00:01.123", "close": 100., "open": 99., "high": 999., "low": 1., "total_volume": 10., "buy_volume": 1., "sell_volume": 2., "change_rate": 1.5}
	q, ok := DecodeQuote(r, Instrument{Market: "twse"}, at("09:00:10"))
	if !ok || *q.TotalVolume != 10000 || *q.ChangeRate != 1.5 {
		t.Fatalf("quote: %+v", q)
	}
	// Inside the opening minute the day's first cumulative volume is the
	// minute's volume; a first snapshot later in the session knows none.
	if v, missing := VolumeDelta(nil, q); missing || v == nil || *v != 10000 {
		t.Fatal("opening minute lost its volume", v, missing)
	}
	yesterday := q
	yesterday.TradingDate = "2026-11-03"
	if v, missing := VolumeDelta(&yesterday, q); missing || v == nil || *v != 10000 {
		t.Fatal("previous day's quote hid the opening volume", v, missing)
	}
	late := q
	late.FetchedAt = at("09:01:00")
	if v, missing := VolumeDelta(nil, late); v != nil || !missing {
		t.Fatal("first observation after the opening minute invented volume")
	}
	prev := q
	q.FetchedAt = at("09:00:20")
	v := int64(12000)
	q.TotalVolume = &v
	delta, missing := VolumeDelta(&prev, q)
	if missing || delta == nil || *delta != 2000 {
		t.Fatal("delta")
	}
	q.FetchedAt = at("09:01:00")
	if delta, missing = VolumeDelta(&prev, q); delta != nil || !missing {
		t.Fatal("disconnection lost")
	}
	q.FetchedAt = at("09:00:20")
	v = 9000
	if delta, missing = VolumeDelta(&prev, q); delta != nil || !missing {
		t.Fatal("counter reset lost")
	}
	emerging, _ := DecodeQuote(r, Instrument{Market: "emerging"}, at("09:00:10"))
	if emerging.Open != nil || *emerging.TotalVolume != 10 {
		t.Fatal("emerging units")
	}
}
func TestOfficialMinuteAndPartialBar(t *testing.T) {
	r := map[string]any{"date": "2026-11-04", "minute": "13:33:00", "open": 100., "high": 102., "low": 99., "close": 101., "volume": 1.234}
	b, ok := OfficialBar(r, "twse", 2)
	if !ok || b.Volume == nil || *b.Volume != 1234 || b.Session != "regular" {
		t.Fatalf("%+v", b)
	}
	b.Source = "sampled"
	if Aggregate([]Bar{b}, 60, at("13:34:00"))[0].Forming {
		t.Fatal("delayed closing bar still forming after last minute")
	}
	if !AggregateMarket([]Bar{b}, 60, at("13:34:00"), "emerging")[0].Forming {
		t.Fatal("emerging closed too early")
	}
	if !Aggregate([]Bar{b}, 60, at("13:33:30"))[0].Forming {
		t.Fatal("current minute should be forming")
	}
	b.Source = "official"
	if Aggregate([]Bar{b}, 60, at("13:34:00"))[0].Forming {
		t.Fatal("official bar forming")
	}
}
