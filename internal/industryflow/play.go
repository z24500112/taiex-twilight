package industryflow

import (
	"cmp"
	"math"
	"slices"
	"strings"
	"time"
)

// What the page works out of the days and months, for what is told or written
// away from it (匯出 Excel and 產業連續流入通知; user, 2027-01-01). playFrames,
// withToday and streak in web/src/industry-flow.ts do the same; both are held
// to testdata/industry-flow-play.json.

// The units a flow is played in: UnitWeek moves a day at a time and shows the
// five days up to it together.
const (
	UnitWeek  = "week"
	UnitDay   = "day"
	UnitMonth = "month"
)

// Point is an industry in a frame. Money is in hundred million NT dollars,
// Amount a day's average; Share is its part of what the market traded, Delta
// how far that is from the days before, Move its move, in percent.
type Point struct {
	Amount  float64  `json:"amount"`
	Share   float64  `json:"share"`
	Delta   *float64 `json:"delta"`
	Move    *float64 `json:"move"`
	Foreign *float64 `json:"foreign"`
	Trust   *float64 `json:"trust"`
	Inst    *float64 `json:"inst"`
	Broker  *float64 `json:"broker"`
	Up      float64  `json:"up"`
	Down    float64  `json:"down"`
	Stocks  float64  `json:"stocks"`
}

// Moment is a frame as it is shown: From..To are the days it covers. Partial:
// the institutions or the brokers of its last day are not in yet.
type Moment struct {
	Date    string   `json:"date"`
	From    string   `json:"from"`
	To      string   `json:"to"`
	Live    bool     `json:"live"`
	Partial bool     `json:"partial"`
	Points  []*Point `json:"points"`
}

// Measures are what a frame can be read by, in the page's order.
var Measures = []string{"share", "inst", "foreign", "trust", "broker"}

// Measured is a point's figure of a measure, nil without one.
func Measured(p *Point, measure string) *float64 {
	if p == nil {
		return nil
	}
	switch measure {
	case "share":
		return p.Delta
	case "inst":
		return p.Inst
	case "foreign":
		return p.Foreign
	case "trust":
		return p.Trust
	case "broker":
		return p.Broker
	}
	return nil
}

// WithToday puts today's figures in their place: live ones give way to the
// day's own.
func WithToday(flow Flow, today *Today) Flow {
	if today == nil || flow.Unit != UnitDay {
		return flow
	}
	n := len(flow.Frames)
	if n > 0 && (flow.Frames[n-1].Date > today.Date || flow.Frames[n-1].Date == today.Date && today.Live) {
		return flow
	}
	out := Flow{Unit: flow.Unit, Industries: slices.Clone(flow.Industries)}
	extra := []string{}
	for name := range today.Values {
		if !slices.Contains(flow.Industries, name) {
			extra = append(extra, name)
		}
	}
	slices.Sort(extra)
	out.Industries = append(out.Industries, extra...)
	if n > 0 && flow.Frames[n-1].Date == today.Date {
		n--
	}
	for _, f := range flow.Frames[:n] {
		f.Values = append(slices.Clone(f.Values), make([]*Values, len(extra))...)
		out.Frames = append(out.Frames, f)
	}
	last := Frame{Date: today.Date, Values: make([]*Values, len(out.Industries))}
	for i, name := range out.Industries {
		last.Values[i] = today.Values[name]
	}
	out.Frames = append(out.Frames, last)
	return out
}

func added(list []*float64) *float64 {
	var sum float64
	known := false
	for _, v := range list {
		if v != nil {
			sum += *v
			known = true
		}
	}
	if !known {
		return nil
	}
	return &sum
}

func marketTotal(f Frame) (sum float64) {
	for _, v := range f.Values {
		if v != nil && v[0] != nil {
			sum += *v[0]
		}
	}
	return sum
}

// Play is what each of the last limit frames shows: an industry's part of
// what the market traded beside its part over the twenty days (three months)
// before. live is the date of a frame made of live quotes.
func Play(flow Flow, unit string, limit int, live string) []Moment {
	span, before := 1, 20
	if unit == UnitWeek {
		span = 5
	}
	if unit == UnitMonth {
		before = 3
	}
	totals := make([]float64, len(flow.Frames))
	for i, f := range flow.Frames {
		totals[i] = marketTotal(f)
	}
	out := []Moment{}
	// At least half of the days to compare with, as at the very beginning.
	for n := max(span-1+(before+1)/2, len(flow.Frames)-limit); n < len(flow.Frames); n++ {
		first := n - span + 1
		window, all := flow.Frames[first:n+1], 0.
		for _, v := range totals[first : n+1] {
			all += v
		}
		start := max(0, first-before)
		base, baseTotals := flow.Frames[start:first], totals[start:first]
		m := Moment{Date: flow.Frames[n].Date, From: window[0].Date, To: flow.Frames[n].Date, Live: live != "" && flow.Frames[n].Date == live, Points: make([]*Point, len(flow.Industries))}
		if unit == UnitMonth {
			m.From, m.To = m.Date+"-01", monthEnd(m.Date)
		}
		for i := range flow.Industries {
			own := make([]*Values, len(window))
			for k, f := range window {
				own[k] = f.Values[i]
			}
			column := func(k int) []*float64 {
				list := make([]*float64, len(own))
				for j, v := range own {
					if v != nil {
						list[j] = v[k]
					}
				}
				return list
			}
			traded := added(column(0))
			if traded == nil || *traded == 0 || all == 0 {
				continue
			}
			p := &Point{Share: *traded / all * 100}
			days := 0
			for _, v := range own {
				if v != nil {
					days++
				}
			}
			if unit == UnitMonth {
				days = window[0].Days
			}
			p.Amount = *traded / 100 / float64(max(1, days))
			if len(base) > 0 {
				past := 0.
				for k, f := range base {
					if v := f.Values[i]; v != nil && v[0] != nil && baseTotals[k] > 0 {
						past += *v[0] / baseTotals[k] * 100
					}
				}
				delta := p.Share - past/float64(len(base))
				p.Delta = &delta
			}
			move, moved := 1., false
			for _, v := range column(1) {
				if v != nil {
					move *= 1 + *v/100
					moved = true
				}
			}
			if moved {
				move = (move - 1) * 100
				p.Move = &move
			}
			net := func(k int) *float64 {
				v := added(column(k))
				if v != nil {
					*v /= 100
				}
				return v
			}
			dealer := net(4)
			p.Foreign, p.Trust, p.Broker = net(2), net(3), net(5)
			p.Inst = added([]*float64{p.Foreign, p.Trust, dealer})
			if v := own[len(own)-1]; v != nil {
				for k, to := range map[int]*float64{6: &p.Up, 7: &p.Down, 8: &p.Stocks} {
					if v[k] != nil {
						*to = *v[k]
					}
				}
			}
			m.Points[i] = p
		}
		some, inst, broker := false, false, false
		for _, v := range flow.Frames[n].Values {
			if v != nil {
				some, inst, broker = true, inst || v[2] != nil, broker || v[5] != nil
			}
		}
		m.Partial = some && (!inst || !broker)
		out = append(out, m)
	}
	return out
}

func monthEnd(month string) string {
	at, err := time.Parse("2006-01", month)
	if err != nil {
		return month
	}
	return at.AddDate(0, 1, -1).Format(time.DateOnly)
}

// Streak is how many frames in a row up to k an industry went the way it goes
// at k: the count is negative for one that sells or shrinks, 0 for neither.
func Streak(frames []Moment, k, industry int, measure string) int {
	sign := func(n int) int {
		v := Measured(frames[n].Points[industry], measure)
		if v == nil || math.IsNaN(*v) {
			return 0
		}
		return cmp.Compare(*v, 0)
	}
	way, n := sign(k), 0
	for way != 0 && n <= k && sign(k-n) == way {
		n++
	}
	return n * way
}

// Ranked are the industries of a frame by a measure, the most bought first,
// and those without a figure last by their names.
func Ranked(names []string, m Moment, measure string) []int {
	order := []int{}
	for i, p := range m.Points {
		if p != nil {
			order = append(order, i)
		}
	}
	slices.SortStableFunc(order, func(a, b int) int {
		x, y := Measured(m.Points[a], measure), Measured(m.Points[b], measure)
		switch {
		case x == nil && y == nil:
			return strings.Compare(names[a], names[b])
		case x == nil:
			return 1
		case y == nil:
			return -1
		}
		return cmp.Compare(*y, *x)
	})
	return order
}
