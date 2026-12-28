package disposition

import (
	"math"
)

// Input is what a stock's next-day thresholds are computed from, all known
// at the close of day D. The series are business days in order ending on D.
type Input struct {
	Market                   string
	ETF                      bool
	Closes, Changes, Volumes []float64 // volumes in shares
	Issued                   float64   // shares
	// The average cumulative change of the market's stocks and of the
	// stock's category over the five days the next day's window shares:
	// the next day itself is unknown and taken as flat. NaN unknown.
	MarketFive, CategoryFive float64
	// PE is D's, 0 when it is negative; NaN unknown.
	PE float64
	// 第七款 reads the previous day's (D's) 券資比 and 融資／融券使用率 (in
	// percent) and the lowest 券資比 of the six days. NaN unknown.
	ShortMargin, MarginUse, ShortUse, ShortMarginMin float64
	// Only a 第一款 announcement completes a route.
	NeedsFirst bool
}

// Option is one way the next day's announcement could count.
type Option struct {
	Clause int     `json:"clause"`
	Up     bool    `json:"up"`
	Window int     `json:"window,omitempty"` // 第二款's days
	Price  float64 `json:"price"`            // the close needed
	// Percent is the cut daily change of that close: positive up.
	Percent   float64 `json:"percent"`
	Reachable bool    `json:"reachable"` // within the limit prices
	// Lots is the volume needed (第三、四款), in lots.
	Lots float64 `json:"lots,omitempty"`
	// Met is 第七款's 券資比 condition, known that evening.
	Met *bool `json:"met,omitempty"`
	// Counts is false when the route needs 第一款 and this is another.
	Counts bool   `json:"counts"`
	Note   string `json:"note,omitempty"`
}

// Thresholds are a stock's next-day options.
type Thresholds struct {
	Reference float64  `json:"reference"`
	LimitUp   float64  `json:"limit_up"`
	LimitDown float64  `json:"limit_down"`
	Five      float64  `json:"five"` // the last five cut daily percents added
	Lots      float64  `json:"lots"` // D's volume in lots
	Options   []Option `json:"options"`
	// Easiest is the counting option with the smallest move: within the
	// limits, its known conditions met, and for a volume condition D's own
	// volume already enough. Distance is that move in percent, 0 when even
	// an unchanged close counts; NaN none.
	Easiest  *Option `json:"easiest,omitempty"`
	Distance float64 `json:"-"`
}

func lastN(v []float64, n int) []float64 {
	if len(v) < n {
		return nil
	}
	return v[len(v)-n:]
}

// Compute works out the options by the rules v1 and v2 were released with. It
// needs at least six closes.
func Compute(in Input) Thresholds { return ComputeBy(in, Markets[in.Market]) }

// ComputeBy works them out by the rules given.
func ComputeBy(in Input, r Rules) Thresholds {
	n := len(in.Closes)
	t := Thresholds{Distance: math.NaN()}
	if n < 6 || in.Closes[n-1] <= 0 {
		return t
	}
	ref := in.Closes[n-1]
	t.Reference = ref
	t.LimitUp, t.LimitDown = Limits(ref, in.ETF)
	for i := n - 5; i < n; i++ {
		change := math.NaN()
		if i < len(in.Changes) {
			change = in.Changes[i]
		}
		if math.IsNaN(change) {
			change = in.Closes[i] - in.Closes[i-1]
		}
		t.Five += DailyPercent(in.Closes[i], change)
	}
	t.Five = math.Round(t.Five*100) / 100
	if len(in.Volumes) > 0 {
		t.Lots = math.Round(in.Volumes[len(in.Volumes)-1] / 1000)
	}
	// need is the next day's cut percent past which the six-day change is
	// past threshold (up) or below its negative (down), and gap away from the
	// averages.
	category := in.CategoryFive
	if r.CategoryByPE && (in.PE <= 0 || in.PE >= 60) {
		category = math.NaN()
	}
	need := func(threshold, gap float64, up bool) float64 {
		gapUp, gapDown := math.Inf(-1), math.Inf(1)
		for _, avg := range []float64{in.MarketFive, category} {
			if !math.IsNaN(avg) {
				gapUp = math.Max(gapUp, avg+gap)
				gapDown = math.Min(gapDown, avg-gap)
			}
		}
		if up {
			return math.Max(threshold, gapUp) - t.Five
		}
		return math.Min(-threshold, gapDown) - t.Five
	}
	add := func(o Option) {
		o.Percent = math.Round((o.Price/ref-1)*10000) / 100
		o.Counts = !in.NeedsFirst || o.Clause == 1
		if !o.Counts {
			o.Note = "這條路線只認第一款"
		}
		t.Options = append(t.Options, o)
	}
	price := func(pct float64, up bool) (float64, bool) { return PriceFor(ref, pct, up, in.ETF) }
	start := in.Closes[n-5] // the window's first day: D-4
	firstGap := r.Gap
	if r.FirstGap > 0 {
		firstGap = r.FirstGap
	}
	for _, up := range []bool{true, false} {
		// 第一款.
		if r.FirstMinClose == 0 || ref >= r.FirstMinClose {
			p, ok := price(need(r.First, firstGap, up), up)
			low, lowOK := price(need(r.FirstLow, firstGap, up), up)
			if r.FirstLow == 0 {
				low, lowOK = p, false
			} else if up {
				if s := start + r.FirstSpread; low < s {
					low, lowOK = s, s <= t.LimitUp
				}
				if lowOK && low < p {
					p, ok = low, true
				}
			} else {
				if s := start - r.FirstSpread; low > s {
					low, lowOK = s, s >= t.LimitDown && s > 0
				}
				if lowOK && low > p {
					p, ok = low, true
				}
			}
			add(Option{Clause: 1, Up: up, Price: p, Reachable: ok})
		}
		// 第三、四、七款 share the six-day change.
		p, ok := price(need(r.Six, r.Gap, up), up)
		if len(in.Volumes) >= 60 {
			avg := 0.0
			for _, v := range lastN(in.Volumes, 60) {
				avg += v
			}
			add(Option{Clause: 3, Up: up, Price: p, Reachable: ok, Lots: math.Max(r.ThirdLots, math.Ceil(avg/60*5/1000))})
		}
		if in.Issued > 0 {
			add(Option{Clause: 4, Up: up, Price: p, Reachable: ok, Lots: math.Ceil(in.Issued * r.Turnover / 100 / 1000)})
		}
		if !math.IsNaN(in.ShortMargin) && !math.IsNaN(in.MarginUse) && !math.IsNaN(in.ShortUse) {
			met := in.ShortMargin >= r.ShortMargin && in.MarginUse >= r.MarginUse && in.ShortUse >= r.ShortUse &&
				(math.IsNaN(in.ShortMarginMin) || in.ShortMargin >= 4*in.ShortMarginMin)
			add(Option{Clause: 7, Up: up, Price: p, Reachable: ok, Met: &met})
		}
	}
	// 第二款: 起迄 change over 30, 60 and 90 days (rises; the gap over the
	// market is not checked here).
	for k, days := range LongDays {
		if n < days-1 {
			continue
		}
		base := in.Closes[n-days+1]
		target := base * (1 + r.Long[k]/100)
		tick := Tick(target, in.ETF)
		p := round(math.Ceil(round(target/tick)) * tick)
		if p <= target {
			p = round(p + tick)
		}
		if p < t.LimitDown {
			p = t.LimitDown
		}
		add(Option{Clause: 2, Up: true, Window: days, Price: p, Reachable: p <= t.LimitUp, Note: "未計與大盤的差幅"})
	}
	t.pick()
	return t
}

// pick sets Easiest and Distance from the options.
func (t *Thresholds) pick() {
	t.Easiest, t.Distance = nil, math.NaN()
	for i := range t.Options {
		o := &t.Options[i]
		if !o.Counts || !o.Reachable || (o.Met != nil && !*o.Met) || (o.Lots > 0 && t.Lots < o.Lots) {
			continue
		}
		d := math.Max(0, o.Percent)
		if !o.Up {
			d = math.Max(0, -o.Percent)
		}
		if t.Easiest == nil || d < t.Distance {
			t.Easiest, t.Distance = o, d
		}
	}
}
