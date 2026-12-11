package analysis

import (
	"fmt"
	"math"
	"testing"
)

func category(p OwnershipPoint, id string) OwnershipCategory {
	for _, c := range p.Categories {
		if c.ID == id {
			return c
		}
	}
	panic("no category " + id)
}

func TestOwnershipExactWindowAndMissing(t *testing.T) {
	days := []OwnershipDay{}
	for i := 0; i < 22; i++ {
		days = append(days, OwnershipDay{Date: fmt.Sprintf("2026-10-%02d", i+1), Foreign: number(float64(100 + i)), Margin: number(float64(50 + i)), Short: number(0), TrustNet: number(1.234), DealerNet: number(-2), Issued: number(1000000)})
	}
	p := DeriveOwnership(days, "stock")[20]
	if p.BaselineDate != days[0].Date || p.WindowFrom != days[1].Date || *category(p, "foreign").Change != 20 || math.Abs(*category(p, "trust").Change-24.68) > 1e-10 {
		t.Fatalf("wrong window: %+v", p)
	}
	if category(p, "trust").Balance != nil || category(p, "other").Ratio != nil || category(p, "directors").Balance != nil {
		t.Fatal("invented holdings")
	}
	if *category(p, "short").Change != 0 || *category(p, "short").Ratio != 0 {
		t.Fatal("zero lost")
	}
	days[4].TrustNet = nil
	days[20].Issued = nil
	p = DeriveOwnership(days, "stock")[20]
	if category(p, "trust").Change != nil || category(p, "foreign").Change == nil || category(p, "foreign").Ratio != nil {
		t.Fatal("missing data replaced")
	}
	p = DeriveOwnership(days, "etf")[19]
	if category(p, "foreign").RatioReason != "不適用" || category(p, "foreign").Change != nil {
		t.Fatal("ETF/baseline")
	}
}

// 6182 (合晶) on 2026-12-08 as the 籌碼K線 app shows it: directors 21,860,
// foreign 151,808 (+9,385), trust 1,072 (-1,778), dealer 914 (+798),
// margin 31,755 (-9,075), short 584 (-839). The app's other (455,567) takes
// its own issued lots (641,700); the site's official count is 639,804,347.
func TestOwnershipHolderTable(t *testing.T) {
	days := make([]OwnershipDay, 21)
	for i := range days {
		days[i] = OwnershipDay{Date: fmt.Sprintf("d%02d", i), TrustNet: number(0), DealerNet: number(0)}
	}
	days[0].Foreign, days[0].Margin, days[0].Short, days[0].Issued = number(142423.0), number(40830), number(1423), number(639230339)
	days[0].TrustHold, days[0].DealerHold, days[0].Directors = number(2850), number(116), number(21860)
	days[20] = OwnershipDay{Date: "2026-12-08", Foreign: number(151807.839), Margin: number(31755), Short: number(584), Issued: number(639804347),
		TrustHold: number(1072), DealerHold: number(914), Directors: number(21860), TrustNet: number(-1778), DealerNet: number(798)}
	p := DeriveOwnership(days, "stock")[20]
	var order []string
	for _, c := range p.Categories {
		order = append(order, c.ID)
	}
	if fmt.Sprint(order) != fmt.Sprint(OwnershipOrder) {
		t.Fatal("order", order)
	}
	directors, trust, other := category(p, "directors"), category(p, "trust"), category(p, "other")
	if *directors.Balance != 21860 || *directors.Change != 0 || math.Abs(*directors.Ratio-21860000/639804347.0) > 1e-12 || directors.Estimated {
		t.Fatalf("directors %+v", directors)
	}
	if *trust.Balance != 1072 || *trust.Change != -1778 || !trust.Estimated || *category(p, "dealer").Balance != 914 || *category(p, "dealer").Change != 798 {
		t.Fatalf("trust/dealer %+v %+v", trust, category(p, "dealer"))
	}
	if math.Abs(*other.Balance-453671.508) > 1e-6 || !other.Estimated {
		t.Fatalf("other %+v", other)
	}
	before := 639230.339 - 142423 - 2850 - 116 - 40830 - 1423
	if math.Abs(*other.Change-(*other.Balance-before)) > 1e-9 {
		t.Fatalf("other change %v", *other.Change)
	}
	days[20].DealerHold = nil
	p = DeriveOwnership(days, "stock")[20]
	if category(p, "other").Balance != nil || category(p, "other").BalanceReason == "" || category(p, "dealer").BalanceReason == "" {
		t.Fatal("other computed without the dealer estimate")
	}
	days[0].Directors = nil
	if c := category(DeriveOwnership(days, "stock")[20], "directors"); c.Change != nil || c.ChangeReason == "" || c.Balance == nil {
		t.Fatal("directors change without a baseline", c)
	}
}

func TestDirectorShares(t *testing.T) {
	lines := []InsiderLine{
		{"董事長本人", "焦平海", 13064185, 10527}, {"總經理本人", "焦平海", 13064185, 10527},
		{"董事本人", "華榮電線電纜（股）公司", 5261040, 0}, {"董事本人", "吳南陽", 0, 0}, {"董事本人", "甲投資公司", 1500000, 0},
		{"董事本人", "乙投資公司", 1999969, 0}, {"獨立董事本人", "丙", 34838, 0}, {"董事之法人代表人", "丁", 124, 0},
		{"大股東本人", "華榮電線電纜（股）公司", 5261040, 0}, {"副總經理本人", "戊", 870902, 0}, {"監察人本人", "己", 1000, 99},
	}
	if got := DirectorShares(lines); got != 13064185+5261040+1500000+1999969+34838+1000 {
		t.Fatal(got)
	}
	// 雙鴻 (3324), 2026-10: the app's 17,717 lots leave out 林懋元's 5,000
	// shares as a juristic director's representative.
	auras := []InsiderLine{{"獨立董事本人", "邱輝欽", 0, 90000}, {"董事本人", "(王晉)鴻投資有限公司", 1054, 0},
		{"董事之法人代表人", "林懋元", 5000, 0}, {"獨立董事本人", "張森河", 30000, 0}, {"董事本人", "鄭和彬", 4324094, 0},
		{"董事長本人", "林育申", 13362686, 8000}}
	if got := DirectorShares(auras); got/1000 != 17717 {
		t.Fatal(got)
	}
}

func TestEstimateHoldings(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	flows := []FlowDay{{"2026-09-29", f(5), f(10)}, {"2026-09-30", f(-3), f(-30)}, {"2026-10-01", f(-2), f(4)}, {"2026-10-02", nil, nil}, {"2026-10-05", f(-4000), f(1)}, {"2026-10-06", f(7), f(1)}}
	// The quarter's report gives 3,103 lots at the close of 2026-09-30.
	held := EstimateHoldings(flows, []TrustAnchor{{"2026-09-30", "2026-09-30", 3103}})
	if *held["2026-09-29"].Trust != 5 || held["2026-09-29"].TrustBase != "" || *held["2026-09-30"].Trust != 3103 || held["2026-09-30"].TrustBase != "2026-09-30" {
		t.Fatal("anchor", held)
	}
	if *held["2026-10-01"].Trust != 3101 || held["2026-10-02"].Trust != nil || *held["2026-10-05"].Trust != 0 || *held["2026-10-06"].Trust != 7 {
		t.Fatal("flows after the anchor", held)
	}
	if *held["2026-09-30"].Dealer != 0 || *held["2026-10-01"].Dealer != 4 || *held["2026-10-06"].Dealer != 6 {
		t.Fatal("dealer floored at zero", held)
	}
	// An anchor on a day without flows applies before the next day's flow.
	held = EstimateHoldings(flows, []TrustAnchor{{"2026-10-03", "2026-10-03", 100}})
	if *held["2026-10-05"].Trust != 0 || *held["2026-10-01"].Trust != 0 {
		t.Fatal("anchor between days", held)
	}
	held = EstimateHoldings(flows[4:], []TrustAnchor{{"2026-10-03", "2026-10-03", 5000}})
	if *held["2026-10-05"].Trust != 1000 || held["2026-10-05"].TrustBase != "2026-10-03" {
		t.Fatal("anchor before the first flow", held)
	}
}

// The retail share is every holder of 100 lots or fewer over all shares:
// 合晶 6182 on 2026-12-04, 76.20% by the holder table's own percentages.
func TestHolderRetailShare(t *testing.T) {
	levels := []string{"1-999", "1,000-5,000", "5,001-10,000", "10,001-15,000", "15,001-20,000", "20,001-30,000", "30,001-40,000", "40,001-50,000", "50,001-100,000",
		"100,001-200,000", "200,001-400,000", "400,001-600,000", "600,001-800,000", "800,001-1,000,000", "more than 1,000,001", "差異數調整（說明4）", "total"}
	units := []float64{14509341, 233881463, 85862336, 38132482, 27200770, 30086634, 16618449, 13031556, 29983831,
		19372649, 11380763, 10850809, 4872836, 10366912, 95623292, 0, 641774123}
	people := []float64{109119, 125193, 11478, 3082, 1494, 1204, 471, 287, 433, 147, 41, 21, 7, 12, 38, 0, 253027}
	week := func(date string, moved float64) []HolderRow {
		rows := []HolderRow{}
		for i, l := range levels {
			u := units[i]
			// Shares moving from the 1,000-5,000 level to the largest holders.
			if i == 1 {
				u -= moved
			}
			if i == 14 {
				u += moved
			}
			rows = append(rows, HolderRow{Date: date, Level: l, Units: number(u), People: number(people[i])})
		}
		return rows
	}
	weeks := DeriveHolders(append(week("2026-11-27", 0), week("2026-12-04", 6417741.23)...))
	first, second := weeks[0], weeks[1]
	if math.Abs(*first.RetailRatio-489306862/641774123.0) > 1e-12 || math.Round(*first.RetailRatio*10000) != 7624 || *first.RetailPeople != 252761 || first.RetailChange != nil {
		t.Fatalf("retail share %v people %v change %v", *first.RetailRatio, *first.RetailPeople, first.RetailChange)
	}
	// 200 and 400 lots or fewer add the next levels; with the holders of more
	// than 400 lots they make every share.
	if math.Abs(*first.Retail200Ratio-(489306862+19372649)/641774123.0) > 1e-12 || *first.Retail200People != 252761+147 {
		t.Fatalf("200 lots %v people %v", *first.Retail200Ratio, *first.Retail200People)
	}
	if math.Abs(*first.Retail400Ratio+*first.Ratio400-1) > 1e-12 || *first.Retail400People != 252761+147+41 {
		t.Fatalf("400 lots %v + %v people %v", *first.Retail400Ratio, *first.Ratio400, *first.Retail400People)
	}
	// One percent of the shares left the small holders in a week.
	if math.Abs(*second.RetailChange+1) > 1e-9 || math.Abs(*second.Retail200Change+1) > 1e-9 || math.Abs(*second.Retail400Change+1) > 1e-9 || math.Abs(*second.Change1000-1) > 1e-9 {
		t.Fatalf("week change %v %v %v %v", *second.RetailChange, *second.Retail200Change, *second.Retail400Change, *second.Change1000)
	}
	// A missing small level leaves the retail share empty and the large holders as they were.
	rows := week("2026-12-04", 0)
	rows[3].Units = nil
	if w := DeriveHolders(rows)[0]; w.RetailRatio != nil || w.RetailPeople != nil || w.Retail200Ratio != nil || w.Retail400Ratio != nil || w.Ratio400 == nil || len(w.Missing) != 0 {
		t.Fatalf("missing small level: %+v", w)
	}
	// A missing 200,001-400,000 level leaves only the 400-lot share empty.
	rows = week("2026-12-04", 0)
	rows[10].Units = nil
	if w := DeriveHolders(rows)[0]; w.RetailRatio == nil || w.Retail200Ratio == nil || w.Retail400Ratio != nil {
		t.Fatalf("missing 400-lot level: %+v", w)
	}
	// Without head counts the share still stands.
	rows = week("2026-12-04", 0)
	rows[0].People = nil
	if w := DeriveHolders(rows)[0]; w.RetailRatio == nil || w.RetailPeople != nil {
		t.Fatalf("missing head count: %+v", w)
	}
}

func TestHolderRawThresholdsAndMissing(t *testing.T) {
	levels := []string{"400,001-600,000", "600,001-800,000", "800,001-1,000,000", "more than 1,000,001", "total", "差異數調整（說明4）", "200,001-400,000"}
	units := []float64{4149035, 5919536, 7013144, 36625554, 93735132, 999, 6465582}
	rows := []HolderRow{}
	for i, l := range levels {
		rows = append(rows, HolderRow{Date: "2026-11-06", Level: l, Units: number(units[i]), People: number(1)})
	}
	w := DeriveHolders(rows)[0]
	if math.Abs(*w.Ratio400-(4149035+5919536+7013144+36625554)/93735132.0) > 1e-12 || *w.People400 != 4 || *w.People1000 != 1 {
		t.Fatalf("threshold/denominator: %+v", w)
	}
	if *w.Ratio1000 != 36625554/93735132.0 {
		t.Fatal("rounded percent used")
	}
	rows[0].Units = nil
	w = DeriveHolders(rows)[0]
	if w.Ratio400 != nil || w.Ratio1000 == nil || len(w.Missing) == 0 {
		t.Fatal("missing threshold")
	}
	rows[4].Units = nil
	w = DeriveHolders(rows)[0]
	if w.Ratio1000 != nil {
		t.Fatal("missing total")
	}
}
func TestAurasObservedPrecision(t *testing.T) {
	for _, c := range []struct {
		hold, flow, trust, issued float64
		rounded                   float64
	}{{38060917, 36170, 50365, 93661403, 38061}, {37934762, -168155, 397000, 93661403, 37935}} {
		d := OwnershipDay{Date: "2026-11-10", Foreign: number(c.hold / 1000), ForeignNet: number(c.flow / 1000), TrustNet: number(c.trust / 1000), Issued: number(c.issued)}
		p := DeriveOwnership([]OwnershipDay{d}, "stock")[0]
		if math.Round(*category(p, "foreign").Balance) != c.rounded || *category(p, "foreign").Ratio != c.hold/c.issued || *p.ForeignNet != c.flow/1000 {
			t.Fatal("holdings and flow confused")
		}
	}
}
