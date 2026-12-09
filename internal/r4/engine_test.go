package r4

import (
	"encoding/json"
	"math/rand/v2"
	"strings"
	"testing"
	"time"
)

// weekdays lists n weekdays from start on.
func weekdays(start string, n int) []string {
	d, _ := time.Parse("2006-01-02", start)
	var out []string
	for len(out) < n {
		if d.Weekday() != time.Saturday && d.Weekday() != time.Sunday {
			out = append(out, d.Format("2006-01-02"))
		}
		d = d.AddDate(0, 0, 1)
	}
	return out
}

// flat builds price-only rows whose open, high, low and close are the given cents.
func flat(closes ...int64) []Row {
	dates := weekdays("2010-01-04", len(closes))
	rows := make([]Row, len(closes))
	for i, c := range closes {
		p := float64(c) / 100
		rows[i] = Row{Date: dates[i], Open: p, High: p, Low: p, Close: p}
	}
	return rows
}

func cents2(rows []Row) []int64 {
	out := make([]int64, len(rows))
	for i, r := range rows {
		out[i], _ = cents(r.Close)
	}
	return out
}

// Synthetic is a deterministic market with complete inputs and enough sharp
// declines and rebounds to raise warnings, reversals, rebreaks and holds.
func synthetic(n int, seed uint64) []Row {
	rnd := rand.New(rand.NewPCG(seed, 7))
	dates := weekdays("2016-01-04", n)
	close, otc := int64(800000), int64(13000)
	long, short := int64(60000), int64(40000)
	margin, cap := int64(1_300_000_00), int64(26_000_000) // 1300 億 in 1/100000, 260,000 億 in cents
	rows := make([]Row, n)
	shock := 0.0
	for i, d := range dates {
		if rnd.IntN(60) == 0 {
			shock = []float64{-0.035, -0.025, 0.025, 0.03}[rnd.IntN(4)]
		} else if rnd.IntN(6) == 0 {
			shock = 0
		}
		r := shock + rnd.NormFloat64()*0.012
		open := close + int64(float64(close)*rnd.NormFloat64()*0.004)
		close = max(100000, close+int64(float64(close)*r))
		high := max(open, close) + int64(rnd.IntN(int(close/150)+1))
		low := min(open, close) - int64(rnd.IntN(int(close/150)+1))
		long = max(0, long+int64(rnd.IntN(5001))-2500)
		short = max(1, short+int64(-r*80000)+int64(rnd.IntN(4001))-2000)
		cash := int64(r*3e11) + int64(rnd.NormFloat64()*2e10)
		margin = max(10_000_000, margin+int64(float64(margin)*(r*0.5+rnd.NormFloat64()*0.003)))
		cap = max(100_000, cap+int64(float64(cap)*(r+rnd.NormFloat64()*0.001)))
		otc = max(1000, otc+int64(float64(otc)*(r*1.2+rnd.NormFloat64()*0.006)))
		m, c, o := float64(margin)/100000, float64(cap)/100, float64(otc)/100
		l, s, cs := long, short, cash
		rows[i] = Row{Date: d, Open: float64(open) / 100, High: float64(high) / 100, Low: float64(low) / 100,
			Close: float64(close) / 100, LongOI: &l, ShortOI: &s, CashNTD: &cs, MarginYi: &m, MarketCapYi: &c, OTC: &o}
	}
	return rows
}

func TestCentsAreExact(t *testing.T) {
	for x, want := range map[float64]int64{40963.46: 4096346, 0.29: 29, 41438.28: 4143828, 1: 100} {
		if got, e := cents(x); e != nil || got != want {
			t.Errorf("cents(%v) = %d, %v", x, got, e)
		}
	}
	if _, e := cents(1.005); e == nil {
		t.Error("a price with three decimals was accepted")
	}
	// The reversal target is locked low × 1.15 in exact decimals.
	target := decimal(36033.29)
	target.Mul(target, decimal(1.15))
	if float(target) != 41438.2835 {
		t.Errorf("target %v", float(target))
	}
}

func TestDeclineWaveBoundaries(t *testing.T) {
	cases := []struct {
		closes   []int64
		downDays []bool
	}{
		{[]int64{10000, 8500}, []bool{false, true}},                          // exactly 15% below the peak starts a wave
		{[]int64{10000, 8501}, []bool{false, false}},                         // less than 15% does not
		{[]int64{10000, 8500, 9775}, []bool{false, true, true}},              // exactly 15% above the trough does not reset
		{[]int64{10000, 8500, 9776}, []bool{false, true, false}},             // strictly more resets
		{[]int64{10000, 10100, 8585}, []bool{false, false, true}},            // the running peak moves up first
		{[]int64{10000, 8500, 8400, 9661}, []bool{false, true, true, false}}, // the trough moves down
	}
	for _, c := range cases {
		rows := flat(c.closes...)
		waves, _ := declineWaves(rows, cents2(rows))
		for i, want := range c.downDays {
			if waves[i].down != want {
				t.Errorf("%v day %d down=%v, want %v", c.closes, i, waves[i].down, want)
			}
		}
	}
}

func TestMotherTargetIsInclusive(t *testing.T) {
	for _, c := range []struct {
		last   int64
		target bool
	}{{9775, true}, {9774, false}} {
		rows := flat(10000, 8500, c.last)
		cs := cents2(rows)
		waves, _ := declineWaves(rows, cs)
		obs, mothers, e := observe(rows, cs, waves, dayFeatures(rows, cs))
		if e != nil {
			t.Fatal(e)
		}
		if obs[2].targetToday != c.target || len(mothers) != 1 {
			t.Errorf("close %d: target %v, want %v", c.last, obs[2].targetToday, c.target)
		}
		if !obs[2].eligible {
			t.Error("the target day itself is still in the wave")
		}
	}
}

func TestForeignFuturesConditionIsInclusive(t *testing.T) {
	// Net short grows by `more` against a gross 1,000 contracts five days before:
	// 10% (100 contracts) is enough.
	for more, want := range map[int64]tri{100: yes, 99: no} {
		rows := flat(100, 100, 100, 100, 100, 100)
		for i := range rows {
			l, s := int64(500), int64(500)
			if i == 5 {
				s += more
			}
			rows[i].LongOI, rows[i].ShortOI = &l, &s
		}
		fs, e := riskFeatures(rows, cents2(rows))
		if e != nil {
			t.Fatal(e)
		}
		if fs[5].fx != want {
			t.Errorf("net short +%d: flag %v, want %v", more, fs[5].fx, want)
		}
	}
}

func TestValidateRejectsInconsistentRows(t *testing.T) {
	good := flat(100, 101)
	if e := Validate(good); e != nil {
		t.Fatal(e)
	}
	bad := map[string]func(rs []Row){
		"dates out of order": func(rs []Row) { rs[1].Date = rs[0].Date },
		"low above close":    func(rs []Row) { rs[1].Low = rs[1].Close + 1 },
		"three decimals":     func(rs []Row) { rs[1].Close = 1.005; rs[1].Open, rs[1].High, rs[1].Low = 1.005, 1.005, 1.005 },
		"negative interest":  func(rs []Row) { v := int64(-1); rs[1].LongOI = &v },
		"zero market cap":    func(rs []Row) { v := 0.0; rs[1].MarketCapYi = &v },
	}
	for name, change := range bad {
		rs := flat(100, 101)
		change(rs)
		if Validate(rs) == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestPendingKeepsTheLastCompleteReadingApart(t *testing.T) {
	last := Payload{AsOf: "2026-12-04", Data: Data{Status: "complete", Complete: true}}
	last.LastCompleteSnapshot = &Payload{AsOf: "2026-12-03"}
	p := Pending("2026-12-07", []string{"marketCap"}, &last, "必要資料未齊")
	if p.CrashActive != nil || p.R4.Crash.Active != nil || p.R4.Rebreak.Active != nil || p.R4.Reversal.Active != nil {
		t.Fatal("an unknown answer was given a value")
	}
	if p.Risk.Score != nil || p.R4.ActiveLockedLow != nil || p.History != nil || p.Evidence != nil {
		t.Fatal("pending day carries signals")
	}
	if p.LastCompleteSnapshot == nil || p.LastCompleteSnapshot.AsOf != "2026-12-04" || p.LastCompleteSnapshot.LastCompleteSnapshot != nil {
		t.Fatal("last complete reading is not kept under its own date")
	}
	b, _ := json.Marshal(p)
	if !strings.Contains(string(b), `"active":null`) {
		t.Fatalf("unknown is not null: %s", b)
	}
}

// A reading uses no later day: the history computed through a date gives
// the same reading of that date as the longer history.
func TestReadingsNeverUseLaterDays(t *testing.T) {
	rows := synthetic(900, 42)
	full, e := Compute(rows)
	if e != nil {
		t.Fatal(e)
	}
	readings := map[string]int{}
	codes := map[string]int{}
	for k, date := range full.Dates() {
		p, e := full.Payload(date, nil)
		if e != nil {
			t.Fatal(e)
		}
		readings[p.R4.MainReading]++
		codes[p.R4.Reversal.Code+"/"+p.R4.Rebreak.Code+"/"+p.R4.Crash.Code]++
		if k%9 != 0 {
			continue
		}
		index := full.days[k].index
		prefix, e := Compute(rows[:index+1])
		if e != nil {
			t.Fatal(e)
		}
		q, e := prefix.Payload(date, nil)
		if e != nil {
			t.Fatal(e)
		}
		a, _ := json.Marshal(p)
		b, _ := json.Marshal(q)
		if string(a) != string(b) {
			t.Fatalf("%s differs with later days:\n%s\n%s", date, a, b)
		}
	}
	// The path must actually exercise the lifecycle.
	for _, want := range []string{"價格反轉成立，追蹤是否達標", "大回檔警報有效，底部待確認"} {
		if readings[want] == 0 {
			t.Errorf("synthetic path never reads %q: %v", want, readings)
		}
	}
	t.Logf("readings %v", readings)
}

func TestComputeRejectsBadHistory(t *testing.T) {
	if _, e := Compute(nil); e == nil {
		t.Error("empty history accepted")
	}
	if _, e := Compute(flat(100, 101)); e == nil {
		t.Error("history without an evaluated day accepted")
	}
}
