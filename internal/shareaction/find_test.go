package shareaction

import "testing"

// 8101 as the exchange has it: five shares for one while it did not trade, and
// new shares since.
func arima() ([]Bar, []Count) {
	return []Bar{{Date: "2024-08-20", Close: 2.11, Reference: 2.34}, {Date: "2024-08-21", Close: 1.9, Reference: 2.11}, {Date: "2024-11-19", Close: 10.45, Reference: 9.5, Closed: 60},
			{Date: "2024-11-20", Close: 11.45, Reference: 10.45}},
		[]Count{{"2024-08-01", 72831078}, {"2024-09-13", 14566216}, {"2024-10-24", 22666216}, {"2024-11-20", 26666216}}
}

func shares(day string) []Action { return []Action{{Date: day, Shares: true}} }

func TestFindsTheReductionThatNobodyRecorded(t *testing.T) {
	bars, counts := arima()
	found := Find(bars, counts, nil, 10)
	if len(found) != 1 {
		t.Fatalf("found %+v", found)
	}
	f := found[0]
	if f.Date != "2024-11-19" || f.Price != 9.5 || f.Previous.Date != "2024-08-21" || f.Counted != "2024-09-13" || f.Before != 72831078 || f.After != 14566216 || f.Reason != Losses {
		t.Errorf("found %+v", f)
	}
	// One on record, on the day it trades again or in the suspension, is known.
	for _, day := range []string{"2024-11-19", "2024-09-12"} {
		if found := Find(bars, counts, shares(day), 10); len(found) != 0 {
			t.Errorf("recorded on %s: %+v", day, found)
		}
	}
	// One of another time is not this one.
	if found := Find(bars, counts, append(shares("2022-10-03"), append(shares("2024-08-21"), shares("2024-11-20")...)...), 10); len(found) != 1 {
		t.Errorf("other records: %+v", found)
	}
}

func TestFindsWhyTheSharesWereReduced(t *testing.T) {
	for _, tc := range []struct {
		name                   string
		last, reference, after float64
		par, cash              float64
		counted, want          string
	}{
		// Evergreen (2603), 2022-09-19: 400 shares of a thousand and NT$6.
		{"cash", 80.8, 187, .4, 10, 0, "2022-09-20", Refund},
		// 3321, 2023-08-31, whose reference price is cut to a cent.
		{"losses", 6.52, 15.15, 67159793.0 / 156144825, 10, 0, "2022-09-15", Losses},
		// 1806, 2022-11-21: near the par value the price is about the same.
		{"near the par value", 9.22, 9.13, .9, 10, 0, "2022-09-15", Refund},
		// 3356, 2024-11-11: a cash dividend of 2.9 in the suspension.
		{"with a dividend", 62.1, 65.28, .89, 10, 2.9, "2022-09-15", Refund},
		// 1449, 2022-12-12: the exchange counted the old shares for a month.
		{"counted late", 12.2, 17.71, .689, 10, 0, "2022-10-17", Losses},
		{"counted much later", 80.8, 187, .4, 10, 0, "2022-12-19", ""},
		// Without a par value nobody knows what is paid back.
		{"no par value", 80.8, 187, .4, 0, 0, "2022-09-15", ""},
		{"another price", 80.8, 150, .4, 10, 0, "2022-09-15", ""},
	} {
		bars := []Bar{{Date: "2022-09-06", Close: tc.last, Reference: tc.last}, {Date: "2022-09-19", Close: tc.reference, Reference: tc.reference, Closed: 8}}
		recorded := []Action{{Date: "2022-09-08", Cash: tc.cash}}
		found := Find(bars, []Count{{"2022-09-01", 1e9}, {tc.counted, 1e9 * tc.after}}, recorded, tc.par)
		if len(found) != 1 || found[0].Reason != tc.want {
			t.Errorf("%s: %+v", tc.name, found)
		}
	}
}

func TestLeavesTheOthersAlone(t *testing.T) {
	bars, counts := arima()
	resumed := func(change func(*Bar)) []Bar {
		b := append([]Bar{}, bars...)
		change(&b[2])
		return b
	}
	for name, tc := range map[string]struct {
		bars   []Bar
		counts []Count
	}{
		// The first day of a listing has the price of the offer, and no limit.
		"a listing": {resumed(func(b *Bar) { b.Listing = true }), counts},
		// Fewer shares by themselves are treasury shares or a mistyped count.
		"the same price":     {resumed(func(b *Bar) { b.Reference = 1.9 }), counts},
		"no reference price": {resumed(func(b *Bar) { b.Reference = 0 }), counts},
		"no suspension":      {resumed(func(b *Bar) { b.Closed = 1 }), counts},
		// Nobody bought it, and its reference price went with the bids.
		"nobody bought": {resumed(func(b *Bar) {
			b.Reference, b.Quotes = 2.5, []Quote{{"2024-08-22", 2.09}, {"2024-08-23", 2.29}}
		}), counts[:1]},
		// 1435 in June 2026: a wrong reference price for some days.
		"a mistake": {resumed(func(b *Bar) { b.Reference, b.Quotes = 1.9, []Quote{{"2024-11-11", .8}, {"2024-11-12", .79}} }), counts[:1]},
	} {
		if found := Find(tc.bars, tc.counts, nil, 10); len(found) != 0 {
			t.Errorf("%s: %+v", name, found)
		}
	}
}

func TestAsksWhereTheSharesDoNotExplainThePrice(t *testing.T) {
	bars, _ := arima()
	for name, counts := range map[string][]Count{
		"the same shares": {{"2024-08-01", 72831078}},
		"more shares":     {{"2024-08-01", 72831078}, {"2024-09-13", 82831078}},
		"fewer before it": {{"2024-08-01", 72831078}, {"2024-08-15", 14566216}},
	} {
		if found := Find(bars, counts, nil, 10); len(found) != 1 || found[0].Reason != "" || found[0].Counted != "" {
			t.Errorf("%s: %+v", name, found)
		}
	}
	// Two cancellations of one suspension: the one that gives the price.
	found := Find(bars, []Count{{"2024-08-01", 72831078}, {"2024-09-13", 14566216}, {"2024-10-01", 2000000}}, nil, 10)
	if len(found) != 1 || found[0].Counted != "2024-09-13" || found[0].Reason != Losses {
		t.Errorf("two cancellations: %+v", found)
	}
	// It came back a day before anyone bought it (3085 on 2026-10-12).
	bars[2].Reference, bars[2].Quotes = 10.2, []Quote{{"2024-11-15", 1.9}, {"2024-11-18", 9.5}}
	found = Find(bars, []Count{{"2024-08-01", 72831078}, {"2024-09-13", 14566216}}, nil, 10)
	if len(found) != 1 || found[0].Date != "2024-11-18" || found[0].Price != 9.5 || found[0].Reason != Losses {
		t.Errorf("before it was bought: %+v", found)
	}
}
