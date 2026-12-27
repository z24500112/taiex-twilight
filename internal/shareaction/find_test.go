package shareaction

import "testing"

// 8101 as the exchange has it: five shares for one while it did not trade, and
// new shares since.
func arima() ([]Bar, []Count) {
	return []Bar{{"2024-08-20", 2.11, 2.34, true}, {"2024-08-21", 1.9, 2.11, true}, {"2024-11-19", 10.45, 9.5, true}, {"2024-11-20", 11.45, 10.45, true}},
		[]Count{{"2024-08-01", 72831078}, {"2024-09-13", 14566216}, {"2024-10-24", 22666216}, {"2024-11-20", 26666216}}
}

func TestFindsTheReductionThatNobodyRecorded(t *testing.T) {
	bars, counts := arima()
	found := Find(bars, counts, nil, 10)
	if len(found) != 1 {
		t.Fatalf("found %+v", found)
	}
	f := found[0]
	if f.Date != "2024-11-19" || f.Previous.Date != "2024-08-21" || f.Counted != "2024-09-13" || f.Before != 72831078 || f.After != 14566216 || f.Reason != Losses {
		t.Errorf("found %+v", f)
	}
	// One on record, on the day it trades again or in the suspension, is known.
	for _, day := range []string{"2024-11-19", "2024-09-12"} {
		if found := Find(bars, counts, []string{day}, 10); len(found) != 0 {
			t.Errorf("recorded on %s: %+v", day, found)
		}
	}
	// One of another time is not this one.
	if found := Find(bars, counts, []string{"2022-10-03", "2024-08-21", "2024-11-20"}, 10); len(found) != 1 {
		t.Errorf("other records: %+v", found)
	}
}

func TestFindsWhyTheSharesWereReduced(t *testing.T) {
	for _, tc := range []struct {
		name                   string
		last, reference, after float64
		par                    float64
		want                   string
	}{
		// Evergreen (2603), 2022-09-19: 400 shares of a thousand and NT$6.
		{"cash", 80.8, 187, .4, 10, Refund},
		// Lotes (3321), 2023-08-31, whose reference price is cut to a cent.
		{"losses", 6.52, 15.15, 67159793.0 / 156144825, 10, Losses},
		// Without a par value nobody knows what is paid back.
		{"no par value", 80.8, 187, .4, 0, ""},
		{"another price", 80.8, 150, .4, 10, ""},
	} {
		bars := []Bar{{"2022-09-06", tc.last, tc.last, true}, {"2022-09-19", tc.reference, tc.reference, true}}
		found := Find(bars, []Count{{"2022-09-01", 1e9}, {"2022-09-20", 1e9 * tc.after}}, nil, tc.par)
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
		"a listing": {resumed(func(b *Bar) { b.Limited = false }), counts},
		// Fewer shares by themselves are treasury shares or a mistyped count.
		"the same price":     {resumed(func(b *Bar) { b.Reference = 1.9 }), counts},
		"no reference price": {resumed(func(b *Bar) { b.Reference = 0 }), counts},
		"the same shares":    {bars, []Count{{"2024-08-01", 72831078}}},
		"more shares":        {bars, []Count{{"2024-08-01", 72831078}, {"2024-09-13", 82831078}}},
		"fewer before it":    {bars, []Count{{"2024-08-01", 72831078}, {"2024-08-15", 14566216}}},
		"fewer after it":     {bars, []Count{{"2024-08-01", 72831078}, {"2024-12-13", 14566216}}},
		"no suspension":      {[]Bar{{"2024-11-18", 1.9, 1.9, true}, {"2024-11-19", 10.45, 9.5, true}}, []Count{{"2024-08-01", 72831078}, {"2024-11-19", 14566216}}},
	} {
		if found := Find(tc.bars, tc.counts, nil, 10); len(found) != 0 {
			t.Errorf("%s: %+v", name, found)
		}
	}
	// Two cancellations of one suspension: the one that gives the price.
	found := Find(bars, []Count{{"2024-08-01", 72831078}, {"2024-09-13", 14566216}, {"2024-10-01", 2000000}}, nil, 10)
	if len(found) != 1 || found[0].Counted != "2024-09-13" || found[0].Reason != Losses {
		t.Errorf("two cancellations: %+v", found)
	}
}
