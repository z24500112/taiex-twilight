package research

import (
	"math"
	"strings"
	"testing"
)

// actionBars: a held stock's bars, the day before an action and its day,
// with the exchange's limits of that day.
func actionBars(before, day string, close, up, down float64) []Bar {
	b0, b1 := testBar(before, close), testBar(day, close)
	b1.Values = map[string]any{"limit_up": up, "limit_down": down}
	return []Bar{b0, b1}
}

// 1815 富喬, ex-rights and ex-dividend on 2022-08-09: 0.599937 cash and
// 0.2999686 in stock a share, after a close of 13.10, limits 13.35／10.95.
func TestStockDividendAppliesAndChecksItsRatio(t *testing.T) {
	evidence := map[string]any{"StockEarningsDistribution": 0.2999686, "StockStatutorySurplus": 0., "StockExDividendTradingDate": "2022-08-09",
		"CashEarningsDistribution": 0.599937, "CashStatutorySurplus": 0., "CashExDividendTradingDate": "2022-08-09", "CashDividendPaymentDate": "2022-09-28"}
	bars := actionBars("2022-08-08", "2022-08-09", 13.1, 13.35, 10.95)
	in := map[string]Input{"1815": {Daily: bars, Events: []Event{
		// The stock dividend listed first: the cash still counts 1,000 shares.
		{Date: "2022-08-09", Kind: "stock_dividend", Evidence: evidence, Block: "配股缺完整比例、交付與零股處理證據"},
		{Date: "2022-08-09", Kind: "dividend", Cash: 0.599937, PayDate: "2022-09-28", Evidence: evidence},
	}}}
	p := NewPortfolio(DefaultDefinition())
	p.CorporateActions = true
	p.Positions["1815"] = Position{Symbol: "1815", Shares: 1000, EntryPrice: 13, LastPrice: 13.1, Cost: 13000}
	s := Step{}
	p.events("2022-08-09", in, &s)
	pos := p.Positions["1815"]
	if p.Failed || pos.Shares != 1029 {
		t.Fatal(p.Failed, pos, s.Diagnostics)
	}
	// 1,000 × 0.599937 in cash, and 0.99686 of a share at par: 9.97.
	if math.Abs(pos.Income-(599.937+9.97)) > 1e-6 || len(p.Receivables) != 2 || p.Receivables[1].Amount != 9.97 || p.Receivables[1].Date != "2022-09-28" {
		t.Fatal(pos.Income, p.Receivables)
	}
	if len(s.Diagnostics) != 1 || s.Diagnostics[0].Code != "corporate_action_applied" || !strings.Contains(s.Diagnostics[0].Message, "增加 29 股") {
		t.Fatal(s.Diagnostics)
	}

	// The same dividend on a par of 2.50 would make the reference price
	// 10.27, not the limits' 12.15: the ratio does not check, so it stops.
	wrong := map[string]any{}
	for k, v := range evidence {
		wrong[k] = v
	}
	wrong["StockEarningsDistribution"] = 1.2
	q := NewPortfolio(DefaultDefinition())
	q.CorporateActions = true
	q.Positions["1815"] = Position{Symbol: "1815", Shares: 1000, LastPrice: 13.1, Cost: 13000}
	s = Step{}
	q.events("2022-08-09", map[string]Input{"1815": {Daily: bars, Events: []Event{{Date: "2022-08-09", Kind: "stock_dividend", Evidence: wrong, Block: "配股缺完整比例、交付與零股處理證據"}}}}, &s)
	if !q.Failed || s.Diagnostics[0].Code != "corporate_action" || !strings.Contains(s.Diagnostics[0].Message, "無法以除權參考價驗證") {
		t.Fatal(q.Failed, s.Diagnostics)
	}

	// Before research-v11 the stock dividend stops the backtest.
	r := NewPortfolio(DefaultDefinition())
	r.Positions["1815"] = Position{Symbol: "1815", Shares: 1000, LastPrice: 13.1, Cost: 13000}
	s = Step{}
	r.events("2022-08-09", in, &s)
	if !r.Failed || r.Positions["1815"].Shares != 1000 {
		t.Fatal(r.Failed, r.Positions)
	}
}

func TestCorporateActionVersions(t *testing.T) {
	if corporateActions(UntradedEngineVersion) || !corporateActions(EngineVersion) {
		t.Fatal("only research-v11 applies corporate actions")
	}
	if !untradedDays(UntradedEngineVersion) || !untradedDays(EngineVersion) || !suspensionWindows(UntradedEngineVersion) || !p2Horns(UntradedEngineVersion) {
		t.Fatal("research-v11 keeps research-v10's rules")
	}
}

// 6415 矽力-KY changed its par on 2022-07-13: 2,485 before, 621.25 after.
func TestParValueChange(t *testing.T) {
	bars := actionBars("2022-07-05", "2022-07-13", 2485, 683, 560)
	run := func(before, after float64, kind string) (Portfolio, Step) {
		p := NewPortfolio(DefaultDefinition())
		p.CorporateActions = true
		p.Positions["6415"] = Position{Symbol: "6415", Shares: 1000, EntryPrice: 2400, LastPrice: 2485, Cost: 2400000}
		s := Step{}
		p.events("2022-07-13", map[string]Input{"6415": {Daily: bars, Events: []Event{{Date: "2022-07-13", Kind: "split", Block: "分割缺正式換股比例",
			Evidence: map[string]any{"type": kind, "before_price": before, "after_price": after}}}}}, &s)
		return p, s
	}
	p, s := run(2485, 621.25, "面額變更")
	if pos := p.Positions["6415"]; p.Failed || pos.Shares != 4000 || pos.EntryPrice != 600 || pos.LastPrice != 621.25 {
		t.Fatal(p.Failed, pos, s.Diagnostics)
	}
	if p, s = run(2485, 828.33, "面額變更"); !p.Failed || !strings.Contains(s.Diagnostics[0].Message, "不是 2、4 或 10 倍") {
		t.Fatal("a threefold change", p.Failed, s.Diagnostics)
	}
	if p, _ = run(2485, 621.25, "分割減資"); !p.Failed {
		t.Fatal("not a par-value change")
	}
}

// 2368 金像電 refunded capital in cash: it closed at 77.70 before, its
// reference price after was 85.22, opening at 85.20: about 10% of its shares
// for 10 dollars each.
func TestCashCapitalReduction(t *testing.T) {
	bars := actionBars("2022-09-06", "2022-09-19", 77.7, 93.7, 76.7)
	evidence := map[string]any{"ReasonforCapitalReduction": "Cash refund", "ClosingPriceonTheLastTradingDay": 77.7, "PostReductionReferencePrice": 85.22, "OpeningReferencePrice": 85.2}
	run := func(evidence map[string]any) (Portfolio, Step) {
		p := NewPortfolio(DefaultDefinition())
		p.CorporateActions = true
		p.Cash = 0
		p.Positions["2368"] = Position{Symbol: "2368", Shares: 1000, EntryPrice: 75, LastPrice: 77.7, Cost: 75000}
		s := Step{}
		p.events("2022-09-19", map[string]Input{"2368": {Daily: bars, Events: []Event{{Date: "2022-09-19", Kind: "capital_reduction", Evidence: evidence, Block: "減資缺有效股數比例"}}}}, &s)
		return p, s
	}
	p, s := run(evidence)
	pos := p.Positions["2368"]
	// r = (85.22-77.70)/(85.22-10): 900.027 shares remain, 900 kept; 999.73
	// refunded and 0.027 of a share at par.
	if p.Failed || pos.Shares != 900 || p.Cash != 1000 || pos.Income != 1000 || math.Abs(pos.LastPrice-85.22) > .01 {
		t.Fatal(p.Failed, pos, p.Cash, s.Diagnostics)
	}
	if !strings.Contains(s.Diagnostics[0].Message, "現金減資 10.00%") {
		t.Fatal(s.Diagnostics)
	}
	losses := map[string]any{}
	for k, v := range evidence {
		losses[k] = v
	}
	losses["ReasonforCapitalReduction"] = "彌補虧損"
	if p, _ = run(losses); !p.Failed {
		t.Fatal("a reduction to cover losses was applied")
	}
	stale := map[string]any{}
	for k, v := range evidence {
		stale[k] = v
	}
	stale["ClosingPriceonTheLastTradingDay"] = 70.
	if p, s = run(stale); !p.Failed || !strings.Contains(s.Diagnostics[0].Message, "不符") {
		t.Fatal("a close the prices do not show", p.Failed, s.Diagnostics)
	}
}

// 1519 華城 went ex-rights and ex-dividend on 2024-07-25, a day the market
// was closed for typhoon Gaemi (and the 24th): 1 dollar in stock and 6 in
// cash a share, after a close of 940 on the 23rd. The exchange applied it on
// the 26th, limits 933／765. research-v11 applies both there; before, the
// backtest never stepped the 25th and missed them.
func TestActionsOfAClosedDayApplyOnTheNextTradingDay(t *testing.T) {
	evidence := map[string]any{"StockEarningsDistribution": 1., "StockStatutorySurplus": 0., "StockExDividendTradingDate": "2024-07-25",
		"CashEarningsDistribution": 6., "CashStatutorySurplus": 0., "CashExDividendTradingDate": "2024-07-25", "CashDividendPaymentDate": "2024-08-30"}
	bars := actionBars("2024-07-23", "2024-07-26", 940, 933, 765)
	in := map[string]Input{"1519": {Daily: bars, Events: []Event{
		{Date: "2024-07-25", Kind: "dividend", Cash: 6, PayDate: "2024-08-30", Evidence: evidence},
		{Date: "2024-07-25", Kind: "stock_dividend", Evidence: evidence, Block: "配股缺完整比例、交付與零股處理證據"},
	}}}
	held := func(p *Portfolio) {
		p.Last = "2024-07-23"
		p.Positions["1519"] = Position{Symbol: "1519", Shares: 1000, EntryPrice: 900, LastPrice: 940, Cost: 900000}
	}
	p := NewPortfolio(DefaultDefinition())
	p.CorporateActions = true
	held(&p)
	s := Step{}
	p.events("2024-07-26", in, &s)
	pos := p.Positions["1519"]
	if p.Failed || pos.Shares != 1100 || pos.Income != 6000 || len(p.Receivables) != 1 || p.Receivables[0].Date != "2024-08-30" {
		t.Fatal(p.Failed, pos, p.Receivables, s.Diagnostics)
	}
	if len(s.Diagnostics) != 1 || !strings.Contains(s.Diagnostics[0].Message, "2024-07-25 停市，順延至 2024-07-26") {
		t.Fatal(s.Diagnostics)
	}
	// Already applied: the next day does not apply them again.
	p.Last = "2024-07-26"
	s = Step{}
	p.events("2024-07-29", in, &s)
	if p.Positions["1519"].Shares != 1100 || p.Positions["1519"].Income != 6000 {
		t.Fatal("applied twice", p.Positions["1519"])
	}

	// research-v10 never steps the 25th: neither applies, nor stops.
	q := NewPortfolio(DefaultDefinition())
	held(&q)
	s = Step{}
	q.events("2024-07-26", in, &s)
	if q.Failed || q.Positions["1519"].Shares != 1000 || q.Positions["1519"].Income != 0 {
		t.Fatal(q.Failed, q.Positions["1519"])
	}
}

// The actions a backtest of research-v22 stopped on, with the exchanges'
// figures of their days: research-v23 applies them on the terms of the day.
func TestCorporateTerms(t *testing.T) {
	if corporateTerms(OddLotDaysEngineVersion) || !corporateTerms(EngineVersion) || !oddLotDays(OddLotDaysEngineVersion) || !corporateActions(OddLotDaysEngineVersion) || !supportedEngine(OddLotDaysEngineVersion) {
		t.Fatal("only research-v23 applies them, and it keeps research-v22's rules")
	}
	par := func(date string, before, after float64) Event {
		return Event{Date: date, Kind: "split", Block: "x", Evidence: map[string]any{"type": "面額變更", "before_price": before, "after_price": after}}
	}
	stock := func(date string, stock, cash, rate, price float64) Event {
		ev := map[string]any{"StockEarningsDistribution": stock, "StockExDividendTradingDate": date, "CashEarningsDistribution": cash, "CashExDividendTradingDate": "", "CashIncreaseSubscriptionRate": rate, "CashIncreaseSubscriptionpRrice": price}
		if cash > 0 {
			ev["CashExDividendTradingDate"] = date
		}
		return Event{Date: date, Kind: "stock_dividend", Block: "x", Evidence: ev}
	}
	reduction := func(date, reason string, before, after, opening, exright float64) Event {
		return Event{Date: date, Kind: "capital_reduction", Block: "x", Evidence: map[string]any{"ReasonforCapitalReduction": reason, "ClosingPriceonTheLastTradingDay": before,
			"PostReductionReferencePrice": after, "OpeningReferencePrice": opening, "ExrightReferencePrice": exright}}
	}
	split := func(date, kind string, before, after float64) Event {
		return Event{Date: date, Kind: "split", Block: "x", Evidence: map[string]any{"type": kind, "before_price": before, "after_price": after}}
	}
	wisely := []Event{par("2024-09-09", 169.5, 84.75), par("2026-03-09", 199.5, 99.75)}
	for _, c := range []struct {
		name              string
		event             Event
		earlier           []Event
		previous          float64
		up, down          float64
		shares, last, now float64
	}{
		{"8932 at a par of 5", stock("2025-09-08", .4207061155, .28194759, 0, 0), wisely, 241.5, 244.5, 200.5, 1084, 222.76, .71},
		{"8932 at a par of 2.5", stock("2026-08-28", .4804, .7207, 0, 0), wisely, 105, 96.2, 78.8, 1192, 88.07, .4},
		{"5314 at a par of 0.5", stock("2026-08-14", 1.5785146805, 0, 0, 0), []Event{par("2025-03-31", 1390, 69.5)}, 61.3, 16.2, 13.3, 4157, 14.75, .01},
		{"3188 with new shares at 10", stock("2022-08-29", .5, .5, 37.408001255, 10), nil, 15.5, 15.7, 11.65, 1050, 14.76, 0},
		{"8104 with new shares at 32", stock("2025-09-16", .1, .1, 10.341783535, 32), nil, 40.1, 43.55, 34.85, 1010, 39.7, 0},
		{"6548, 2 for 5", split("2022-09-05", "面額變更", 90.6, 36.24), nil, 90.6, 0, 0, 2500, 36.24, 0},
		{"5314, 1 for 20", split("2025-03-31", "面額變更", 1390, 69.5), nil, 1390, 0, 0, 20000, 69.5, 0},
		{"0050, 1 for 4", split("2025-06-18", "分割", 188.65, 47.16), nil, 188.65, 0, 0, 4000, 47.16, 0},
		{"00632R, 7 for 1", split("2024-12-11", "反分割", 3.28, 22.96), nil, 3.28, 0, 0, 142, 22.96, 19.68},
		{"8085 covering losses", reduction("2021-12-27", "彌補虧損", 15.15, 17.02, 17, 0), nil, 15.15, 0, 0, 890, 17.02, 1.29},
	} {
		events := append(append([]Event{}, c.earlier...), c.event)
		parValues(events)
		e := events[len(events)-1]
		bars := []Bar{{Date: e.Date, Values: map[string]any{"limit_up": c.up, "limit_down": c.down}}}
		pos := Position{Symbol: "1", Shares: 1000, EntryPrice: c.previous, LastPrice: c.previous, PeakClose: c.previous, Cost: 1000 * c.previous}
		if _, _, _, _, block := applyAction(pos, c.event, bars, e.Date, false); block == "" {
			t.Errorf("%s: research-v22 did not stop", c.name)
		}
		got, paid, _, note, block := applyAction(pos, e, bars, e.Date, true)
		if block != "" || got.Shares != c.shares || math.Abs(got.LastPrice-c.last) > .01 || math.Abs(paid-c.now) > .001 || math.Abs(got.EntryPrice-got.LastPrice) > 1e-9 || math.Abs(got.PeakClose-got.LastPrice) > 1e-9 {
			t.Errorf("%s: %s %s %+v paid %v", c.name, block, note, got, paid)
		}
	}

	// Cash dividends that went ex during the suspension are not in the price
	// after either: 2323 paid 0.1 on 2022-10-14 and 0.2 on 2026-10-01, 3356
	// 2.9 on 2024-10-31. 1806 traded below its par.
	for _, c := range []struct {
		symbol, last, paid, date string
		dividend                 float64
		before, after, opening   float64
		ratio                    float64
	}{
		{"2323", "2022-10-13", "2022-10-14", "2022-10-24", .1, 6.53, 6.2, 6.2, .06},
		{"2323", "2026-09-30", "2026-10-01", "2026-10-12", .2, 11, 10.88, 10.9, .1},
		{"3356", "2024-10-30", "2024-10-31", "2024-11-11", 2.9, 62.1, 65.28, 65.3, .11},
		{"1806", "2022-11-09", "2022-07-18", "2022-11-21", 1, 9.22, 9.13, 9.13, .1},
	} {
		events := []Event{{Date: c.paid, Kind: "dividend", Cash: c.dividend}, reduction(c.date, "Cash refund", c.before, c.after, c.opening, -1)}
		suspendedDividends(events, []Bar{{Date: c.last, Close: c.before}, {Date: c.date, Close: c.after}})
		pos := Position{Symbol: c.symbol, Shares: 10000, EntryPrice: c.before, LastPrice: c.before, Cost: 10000 * c.before}
		got, refund, _, note, block := applyAction(pos, events[1], nil, c.date, true)
		// The prices are rounded, so the ratio is near, and what the holder
		// has is worth what it was, the dividend aside.
		worth := got.Shares*got.LastPrice + refund + 10000*events[1].Cash
		if block != "" || math.Abs(1-got.Shares/10000-c.ratio) > .01 || math.Abs(worth-10000*c.before) > .002*10000*c.before || math.Abs(got.LastPrice-c.after) > .01 {
			t.Errorf("%s on %s: %s %s %+v", c.symbol, c.date, block, note, got)
		}
	}

	// 4743 went ex-rights on 2024-07-25, when a typhoon closed the market. The
	// provider's limits of the 26th are 10 % off the 185 of the 23rd; the
	// exchange's result of the 25th has those of 176.2.
	result := []map[string]any{{"dataset": "TaiwanStockDividendResult", "date": "2024-07-25", "payload": map[string]any{"before_price": 185., "max_price": 193.5, "min_price": 159.}}}
	typhoon := func(closed bool, before float64) []Bar {
		days := []Bar{{Date: "2024-07-23", Close: before, Values: map[string]any{}}, {Date: "2024-07-26", Close: 170, Values: map[string]any{"limit_up": 203.5, "limit_down": 166.5}}}
		if !closed {
			days[1].Date = "2024-07-25"
		}
		closedDayLimits(days, result)
		return days
	}
	if days := typhoon(true, 185); days[1].Values["limit_up"] != 193.5 || days[1].Values["limit_down"] != 159. {
		t.Error("the limits of the day after", days[1].Values)
	} else if got, _, _, _, block := applyAction(Position{Symbol: "4743", Shares: 1000, LastPrice: 185, Cost: 1}, stock("2024-07-25", .4996750063, 0, 0, 0), days, "2024-07-26", true); block != "" || got.Shares != 1049 {
		t.Error("4743", block, got)
	}
	if days := typhoon(false, 185); days[1].Values["limit_up"] != 203.5 {
		t.Error("an open day keeps its own limits")
	}
	if days := typhoon(true, 180); days[1].Values["limit_up"] != 203.5 {
		t.Error("a result of another close is not this day's")
	}

	// What the prices do not bear out still stops it.
	bars := []Bar{{Date: "2024-07-26", Values: map[string]any{"limit_up": 203.5, "limit_down": 166.5}}}
	for name, c := range map[string]struct {
		event    Event
		previous float64
	}{
		"4743, a day without its ex-rights limits":   {stock("2024-07-26", .4996750063, 0, 0, 0), 185},
		"a reduction with new shares the same day":   {reduction("2024-07-26", "彌補虧損", 15.15, 17.02, 17, 16.5), 15.15},
		"a reduction after another close":            {reduction("2024-07-26", "彌補虧損", 15.15, 17.02, 17, 0), 14},
		"a reduction that lowers the price":          {reduction("2024-07-26", "彌補虧損", 17.02, 15.15, 15.15, 0), 17.02},
		"a split after another close":                {split("2024-07-26", "分割", 188.65, 47.16), 150},
		"a split whose prices tell more than one":    {split("2024-07-26", "分割", .5, .1), .5},
		"a cash reduction the prices do not explain": {reduction("2024-07-26", "Cash refund", 11, 10.88, 10.9, -1), 11},
	} {
		pos := Position{Symbol: "1", Shares: 1000, EntryPrice: c.previous, LastPrice: c.previous, Cost: 1000}
		if got, _, _, note, block := applyAction(pos, c.event, bars, "2024-07-26", true); block == "" || got.Shares != 1000 {
			t.Errorf("%s was applied: %s %+v", name, note, got)
		}
	}
}
