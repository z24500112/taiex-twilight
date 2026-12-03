package analysis

import (
	"math"
	"time"
)

type Rules struct {
	HoldVolumeMin     float64 `json:"hold_volume_min"`
	LaunchVolumeMin   float64 `json:"launch_volume_min"`
	LaunchTrustMin    float64 `json:"launch_trust_min"`
	LaunchBrokerMin   float64 `json:"launch_broker_min"`
	ImproveBrokerMin  float64 `json:"improve_broker_min"`
	DirectionTrustMin float64 `json:"direction_trust_min"`
	DirectionBasis    string  `json:"direction_basis,omitempty"`
}

func DefaultRules() Rules {
	return Rules{HoldVolumeMin: .10, LaunchVolumeMin: .10, LaunchTrustMin: .01, LaunchBrokerMin: .01, ImproveBrokerMin: .01, DirectionTrustMin: .02, DirectionBasis: BrokerIntervalLotVersion}
}

type Metrics struct {
	E            *float64 `json:"e"`
	F            *float64 `json:"f"`
	G            *float64 `json:"g"`
	D            *float64 `json:"d"`
	M1           *float64 `json:"m1"`
	M5           *float64 `json:"m5"`
	M10          *float64 `json:"m10"`
	M20          *float64 `json:"m20"`
	BrokerLots1  *float64 `json:"broker_lots_1,omitempty"`
	BrokerLots5  *float64 `json:"broker_lots_5,omitempty"`
	BrokerLots10 *float64 `json:"broker_lots_10,omitempty"`
	BrokerLots20 *float64 `json:"broker_lots_20,omitempty"`
	TrustRatio   *float64 `json:"trust_ratio"`
	TrustDays    *float64 `json:"trust_days"`
	BrokerDays   *float64 `json:"broker_days"`
	TrustSum5    *float64 `json:"trust_sum5"`
	TrustTrend   *float64 `json:"trust_trend"`
}
type Day struct {
	Date      string
	Volume    *float64
	TrustNet  *float64
	BrokerNet *float64
	Shares    *float64
	Metrics   Metrics
}
type Result struct {
	ListSignal string         `json:"list_signal"`
	Direction  string         `json:"direction"`
	Status     string         `json:"status"`
	Missing    []string       `json:"missing"`
	Metrics    Metrics        `json:"metrics"`
	Evidence   map[string]any `json:"evidence"`
}

func Ptr(v float64) *float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return nil
	}
	return &v
}
func Ratio(a, b float64) *float64 {
	if b <= 0 {
		return nil
	}
	return Ptr(a / b)
}

// days is ascending and aligned to the market trading calendar; missing sessions remain empty.
func Derive(days []Day) []Day {
	trustStreak, brokerStreak := 0., 0.
	for i := range days {
		d := &days[i]
		d.Metrics = Metrics{}
		m := &d.Metrics
		if d.TrustNet != nil && d.Volume != nil {
			m.TrustRatio = Ratio(*d.TrustNet, *d.Volume)
		}
		trustStreak = streak(trustStreak, d.TrustNet)
		brokerStreak = streak(brokerStreak, d.BrokerNet)
		if d.TrustNet != nil {
			m.TrustDays = Ptr(trustStreak)
		}
		if d.BrokerNet != nil {
			m.BrokerDays = Ptr(brokerStreak)
		}
		for _, n := range []int{1, 5, 10, 20} {
			if i < n-1 {
				continue
			}
			var broker, vol, trust float64
			bv, tv := true, true
			for j := i - n + 1; j <= i; j++ {
				if days[j].BrokerNet == nil || days[j].Volume == nil {
					bv = false
				} else {
					broker += *days[j].BrokerNet
					vol += *days[j].Volume
				}
				if days[j].TrustNet == nil {
					tv = false
				} else {
					trust += *days[j].TrustNet
				}
			}
			if bv {
				p := Ratio(broker, vol)
				switch n {
				case 1:
					m.M1 = p
				case 5:
					m.M5 = p
				case 10:
					m.M10 = p
				case 20:
					m.M20 = p
				}
			}
			if d.Shares != nil && *d.Shares > 0 {
				if n == 5 {
					if tv {
						m.E = Ratio(trust, *d.Shares)
					}
					if bv {
						m.G = Ratio(broker, *d.Shares)
					}
				}
				if n == 10 && tv {
					m.D = Ratio(trust, *d.Shares)
				}
			}
		}
		if i >= 2 {
			var trust, vol float64
			ok := true
			for j := i - 2; j <= i; j++ {
				if days[j].TrustNet == nil || days[j].Volume == nil {
					ok = false
					break
				}
				trust += *days[j].TrustNet
				vol += *days[j].Volume
			}
			if ok {
				m.F = Ratio(trust, vol)
			}
		}
		addTrend(days, i)
	}
	return days
}
func streak(prev float64, net *float64) float64 {
	if net == nil || *net == 0 {
		return 0
	}
	if *net > 0 {
		if prev > 0 {
			return prev + 1
		}
		return 1
	}
	if prev < 0 {
		return prev - 1
	}
	return -1
}
func addTrend(days []Day, i int) {
	if i < 4 {
		return
	}
	values := []float64{}
	sum := 0.
	for j := i; j > i-5; j-- {
		if days[j].Metrics.TrustRatio == nil {
			return
		}
		v := *days[j].Metrics.TrustRatio
		values = append(values, v)
		sum += v
	}
	days[i].Metrics.TrustSum5 = Ptr(sum)
	sign, count := 0., 0.
	if values[0] > values[1] {
		sign = 1
	} else if values[0] < values[1] {
		sign = -1
	}
	if sign != 0 {
		count = 2
		for j := 1; j < 4; j++ {
			if (values[j]-values[j+1])*sign > 0 {
				count++
			} else {
				break
			}
		}
	}
	days[i].Metrics.TrustTrend = Ptr(sign * count)
}
func ImportedTrend(days []Day) []Day {
	for i := range days {
		addTrend(days, i)
	}
	return days
}
func Evaluate(days []Day, i int, r Rules, kind string) Result {
	m := days[i].Metrics
	out := Result{ListSignal: "insufficient", Direction: "insufficient", Status: "incomplete", Missing: []string{}, Metrics: m, Evidence: map[string]any{}}
	if r.DirectionBasis != "" {
		out.Evidence["direction_basis"] = r.DirectionBasis
	}
	if kind == "etf" {
		out.Status = "not_applicable"
		out.ListSignal = "not_applicable"
		out.Direction = "not_applicable"
		out.Evidence["reason"] = "ETF 不套用公司股本 SOP"
		return out
	}
	for _, x := range []struct {
		k string
		v *float64
	}{{"5日投信股本比例", m.E}, {"3日投信成交量比例", m.F}, {"5日主力股本比例", m.G}} {
		if x.v == nil {
			out.Missing = append(out.Missing, x.k)
		}
	}
	listOK := len(out.Missing) == 0 && i >= 2
	if i < 2 {
		out.Missing = append(out.Missing, "同股三個交易日歷史")
	}
	if i >= 2 {
		if days[i-1].Metrics.E == nil {
			listOK = false
			out.Missing = append(out.Missing, "前一交易日投信股本比例")
		}
		if days[i-1].Metrics.G == nil || days[i-2].Metrics.G == nil {
			listOK = false
			out.Missing = append(out.Missing, "前兩交易日主力股本比例")
		}
	}
	if listOK {
		prev, prev2 := days[i-1].Metrics, days[i-2].Metrics
		hold := *m.E < *prev.E && *m.F >= r.HoldVolumeMin
		launch := *m.E >= r.LaunchTrustMin && *m.F >= r.LaunchVolumeMin && *m.G >= r.LaunchBrokerMin
		improve := *m.G > *prev.G && *prev.G > *prev2.G && *m.G >= r.ImproveBrokerMin
		bearish := *m.F < 0 && *m.G < 0
		out.Evidence["list_conditions"] = map[string]bool{"hold": hold, "launch": launch, "improve": improve, "bearish": bearish}
		out.ListSignal = "none"
		switch {
		case hold:
			out.ListSignal = "hold"
		case launch:
			out.ListSignal = "launch"
		case improve:
			out.ListSignal = "improve"
		case bearish:
			out.ListSignal = "bearish"
		}
	}
	direction := EvaluateDirection(m, r.DirectionBasis, &r.DirectionTrustMin)
	out.Direction = direction.Direction
	out.Missing = append(out.Missing, direction.Missing...)
	directionOK := direction.Conditions != nil
	if directionOK {
		out.Evidence["direction_conditions"] = direction.Conditions
	}
	if listOK && directionOK {
		out.Status = "complete"
	} else if listOK || directionOK {
		out.Status = "partial"
	}
	out.Evidence["list_status"] = "missing_data"
	if listOK {
		out.Evidence["list_status"] = "complete"
	} else if i < 2 {
		out.Evidence["list_status"] = "warmup"
	}
	out.Evidence["direction_status"] = "missing_data"
	if directionOK {
		out.Evidence["direction_status"] = "complete"
	}
	out.Evidence["as_of"] = days[i].Date
	return out
}

type DirectionResult struct {
	Direction  string          `json:"direction"`
	Conditions map[string]bool `json:"conditions,omitempty"`
	Missing    []string        `json:"missing,omitempty"`
}

func EvaluateDirection(m Metrics, basis string, trustMin *float64) DirectionResult {
	out := DirectionResult{Direction: "insufficient"}
	m1, m5, m10, m20 := m.M1, m.M5, m.M10, m.M20
	unit := ""
	if basis == BrokerIntervalLotVersion {
		m1, m5, m10, m20 = m.BrokerLots1, m.BrokerLots5, m.BrokerLots10, m.BrokerLots20
		unit = "區間淨張數"
	}
	for _, x := range []struct {
		k string
		v *float64
	}{{"主1" + unit, m1}, {"主5" + unit, m5}, {"主10" + unit, m10}, {"主20" + unit, m20}, {"主買天", m.BrokerDays}, {"投買天", m.TrustDays}, {"當日投信比例", m.TrustRatio}, {"投信比例門檻", trustMin}} {
		if x.v == nil {
			out.Missing = append(out.Missing, x.k)
		}
	}
	if len(out.Missing) > 0 {
		return out
	}
	a := *m1 > *m5 && *m5 > *m10 && *m10 > *m20
	b := *m.BrokerDays > 0 || *m.TrustDays > 0
	c := *m.TrustRatio >= *trustMin || *m.TrustRatio == 0
	d := *m1 < *m5 && *m5 < *m10 && *m10 < *m20
	out.Conditions = map[string]bool{"A": a, "B": b, "C": c, "D": d}
	out.Direction = "neutral"
	if a && b && c {
		out.Direction = "bullish"
	} else if !a && !b && !c && d {
		out.Direction = "bearish"
	}
	return out
}
func ValidDate(s string) bool {
	t, e := time.Parse("2006-01-02", s)
	return e == nil && t.Format("2006-01-02") == s
}
