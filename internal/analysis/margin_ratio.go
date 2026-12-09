package analysis

import "math"

// MarginRatioVersion names the margin ratio indicator's rules.
const MarginRatioVersion = "margin-ratio-highs-v1"

// The margin ratio is the margin (融資) or short (融券) balance's share of the
// exchanges' issued shares, in percent: 3324 on 2026-09-24 had 6,969 lots of
// margin and 205 of short against 93,076,837 shares, 7.49% and 0.22%.
//
// A swing high is a day whose high is above the MarginHighSpan days before it
// and not below the MarginHighSpan days after it; it is confirmed on the last
// of those days. A stock's average high is the mean margin ratio on its latest
// MarginHighCount confirmed swing highs whose ratio reaches its tier's floor.
const (
	MarginHighSpan  = 5
	MarginHighCount = 12
	// MarginBaselineDays is how many trading days back the ratio's move is
	// read from, as the holder table's month.
	MarginBaselineDays = 20
)

// MarginLevels are one capital tier's margin ratio settings in percent:
// Danger and Extreme grade the day's ratio; swing highs whose ratio is below
// Floor are left out of the average high.
type MarginLevels struct {
	Danger  float64 `json:"danger"`
	Extreme float64 `json:"extreme"`
	Floor   float64 `json:"floor"`
}

// MarginTiers are the capital tiers (capital_at) the levels are set for.
var MarginTiers = []string{"large", "medium", "mid_small", "small"}

// DefaultMarginLevels are the levels until an administrator sets them: 6%
// dangerous, 12% extremely so, highs below 6% left out.
var DefaultMarginLevels = MarginLevels{Danger: 6, Extreme: 12, Floor: 6}

// Valid reports whether the levels are percentages of at most two decimals
// with danger below extreme; a zero floor counts every high.
func (l MarginLevels) Valid() bool {
	in := func(v float64) bool { return v >= 0 && v <= 100 && v == round2(v) }
	return in(l.Danger) && in(l.Extreme) && in(l.Floor) && l.Danger > 0 && l.Danger < l.Extreme
}

// Grade names the level a ratio (as shown, two decimals) reaches.
func (l MarginLevels) Grade(ratio *float64) string {
	if ratio == nil {
		return ""
	}
	switch v := round2(*ratio); {
	case v >= l.Extreme:
		return "extreme"
	case v >= l.Danger:
		return "danger"
	}
	return "normal"
}

func round2(v float64) float64 { return math.Round(v*100) / 100 }

// MarginRatioDay is one trading day: its high, the margin and short balances
// in lots and the exchanges' issued shares in effect.
type MarginRatioDay struct {
	Date       string   `json:"date"`
	High       *float64 `json:"high"`
	Margin     *float64 `json:"margin"`
	Short      *float64 `json:"short"`
	Issued     *float64 `json:"issued"`
	IssuedDate string   `json:"issued_date"`
}

// MarginHigh is a confirmed swing high and the ratios on its day.
type MarginHigh struct {
	Date        string   `json:"date"`
	Price       float64  `json:"price"`
	MarginRatio *float64 `json:"margin_ratio"`
	ShortRatio  *float64 `json:"short_ratio"`
	ConfirmedOn string   `json:"confirmed_on"`
	// Counted marks a high whose margin ratio reaches the floor.
	Counted bool `json:"counted"`
}

// MarginRatioPoint is a day's ratios, their level, the ratio 20 trading days
// back, and the average high as known that day.
type MarginRatioPoint struct {
	MarginRatioDay
	MarginRatio   *float64 `json:"margin_ratio"`
	ShortRatio    *float64 `json:"short_ratio"`
	Level         string   `json:"level"`
	BaselineDate  string   `json:"baseline_date"`
	BaselineRatio *float64 `json:"baseline_ratio"`
	AverageHigh   *float64 `json:"average_high"`
	AverageCount  int      `json:"average_count"`
	AverageFrom   string   `json:"average_from"`
}

func marginRatio(lots, issued *float64) *float64 {
	if lots == nil || issued == nil || *issued <= 0 {
		return nil
	}
	return number(*lots * 1000 / *issued * 100)
}

func swingHigh(days []MarginRatioDay, i int) bool {
	if i < MarginHighSpan || i+MarginHighSpan >= len(days) || days[i].High == nil {
		return false
	}
	for j := i - MarginHighSpan; j <= i+MarginHighSpan; j++ {
		if j == i {
			continue
		}
		if days[j].High == nil || *days[j].High > *days[i].High || j < i && *days[j].High == *days[i].High {
			return false
		}
	}
	return true
}

// DeriveMarginRatio gives each day's ratios and average high, and the swing
// highs confirmed by the last day. A day's average high uses only highs
// confirmed by that day.
func DeriveMarginRatio(days []MarginRatioDay, levels MarginLevels) ([]MarginRatioPoint, []MarginHigh) {
	highs := []MarginHigh{}
	confirmed := map[int][]int{}
	for i := range days {
		if !swingHigh(days, i) {
			continue
		}
		h := MarginHigh{Date: days[i].Date, Price: *days[i].High, MarginRatio: marginRatio(days[i].Margin, days[i].Issued),
			ShortRatio: marginRatio(days[i].Short, days[i].Issued), ConfirmedOn: days[i+MarginHighSpan].Date}
		h.Counted = h.MarginRatio != nil && round2(*h.MarginRatio) >= levels.Floor
		confirmed[i+MarginHighSpan] = append(confirmed[i+MarginHighSpan], len(highs))
		highs = append(highs, h)
	}
	points := make([]MarginRatioPoint, len(days))
	counted := []MarginHigh{}
	for i, d := range days {
		for _, k := range confirmed[i] {
			if highs[k].Counted {
				counted = append(counted, highs[k])
			}
		}
		p := MarginRatioPoint{MarginRatioDay: d, MarginRatio: marginRatio(d.Margin, d.Issued), ShortRatio: marginRatio(d.Short, d.Issued)}
		p.Level = levels.Grade(p.MarginRatio)
		if i >= MarginBaselineDays {
			before := days[i-MarginBaselineDays]
			p.BaselineDate, p.BaselineRatio = before.Date, marginRatio(before.Margin, before.Issued)
		}
		if len(counted) > 0 {
			last := counted[max(0, len(counted)-MarginHighCount):]
			sum := 0.0
			for _, h := range last {
				sum += *h.MarginRatio
			}
			p.AverageHigh, p.AverageCount, p.AverageFrom = number(sum/float64(len(last))), len(last), last[0].Date
		}
		points[i] = p
	}
	return points, highs
}
