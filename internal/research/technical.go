package research

import (
	"math"
	"sort"
)

func periodKey(k string, n int) string { return numbered(k+"_", n) }

type ema struct {
	n     int
	seed  []float64
	value *float64
}

func (e *ema) next(v float64) *float64 {
	if e.value == nil {
		e.seed = append(e.seed, v)
		if len(e.seed) == e.n {
			n := mean(e.seed)
			e.value = &n
		}
	} else {
		*e.value += 2 / float64(e.n+1) * (v - *e.value)
	}
	if e.value == nil {
		return nil
	}
	v = *e.value
	return &v
}
func mean(a []float64) float64 {
	v := 0.
	for _, n := range a {
		v += n
	}
	return v / float64(len(a))
}
func put(m map[string]any, k string, v *float64) {
	if v != nil && !math.IsNaN(*v) && !math.IsInf(*v, 0) {
		m[k] = *v
	}
}
func ptr(v float64) *float64 { return &v }
func ratio(a, b float64) any {
	if b <= 0 {
		return nil
	}
	return a / b
}

// Compute once on the entire loaded history. Confirmed zero-trade dates, and a
// screening's days of odd lots only, do not manufacture price bars, while
// unknown gaps reset all recursive price state.
func Technical(bars []Bar, d Definition) {
	TechnicalVersion(bars, d, EngineVersion)
}

func TechnicalVersion(bars []Bar, d Definition, version string) {
	technicalFields(bars, d, version, nil)
}

func technicalFields(bars []Bar, d Definition, version string, want *wanted) {
	p2 := p2Horns(version) && d.HornLookback > 0
	computeTechnical(bars, d, version == LegacyHornEngineVersion || (p2Horns(version) && !p2), want)
	if p2 {
		applyP2Horns(bars, d.HornLookback)
	}
	if usesChartVolume(version) {
		applyChartVolume(bars, want)
	}
}

func bollinger20(closes []float64) (middle, deviation float64) {
	window := closes[len(closes)-20:]
	middle = mean(window)
	var variance float64
	for _, price := range window {
		variance += (price - middle) * (price - middle)
	}
	return middle, math.Sqrt(variance / 20)
}

// The chart ranks yesterday's width against the widths strictly preceding it.
// Keep P2 history separate because calendar-only suspension rows have no chart bar.
func applyP2Horns(bars []Bar, lookback int) {
	var closes, widths []float64
	var previousUpper, previousLower float64
	for i := range bars {
		b := &bars[i]
		delete(b.Values, "boll_bull_horn")
		delete(b.Values, "boll_bear_horn")
		if b.MissingPriceRow && b.Values["suspended"] == true {
			continue
		}
		if b.Gap || b.MissingPriceRow {
			closes, widths = closes[:0], widths[:0]
		}
		if b.ConfirmedZero || b.Untraded || b.Forming {
			continue
		}
		if b.Low <= 0 || b.Close < b.Low || b.Close > b.High {
			closes, widths = closes[:0], widths[:0]
			continue
		}
		closes = append(closes, b.Close)
		if len(closes) < 20 {
			continue
		}
		middle, dev := bollinger20(closes)
		closes = closes[1:]
		upper, lower := middle+2*dev, middle-2*dev
		if len(widths) == lookback+1 {
			previousWidth := widths[lookback]
			var count int
			for _, width := range widths[:lookback] {
				if width <= previousWidth {
					count++
				}
			}
			squeezed := count*100 <= 20*lookback
			b.Values["boll_bull_horn"] = squeezed && b.Close >= upper && upper > previousUpper
			b.Values["boll_bear_horn"] = squeezed && b.Close <= lower && lower < previousLower
			widths = widths[1:]
		}
		widths = append(widths, (upper-lower)/middle)
		previousUpper, previousLower = upper, lower
	}
}

func computeTechnical(bars []Bar, d Definition, includeHorns bool, want *wanted) {
	periods := map[int]bool{5: true, 10: true, 12: true, 14: true, 20: true, 26: true, 60: true, 120: true, 240: true}
	var walk func(Condition)
	walk = func(c Condition) {
		for _, o := range []Operand{c.Left, c.Right} {
			if o.Period > 0 {
				periods[o.Period] = true
			}
		}
		for _, ch := range c.Children {
			walk(ch)
		}
	}
	walk(d.Entry)
	walk(d.Exit)
	for _, set := range d.Sets {
		walk(set.Entry)
		walk(set.Exit)
		for _, c := range []*Condition{set.TakeProfitIf, set.StopLossIf, set.HoldIf, set.AddIf} {
			if c != nil {
				walk(*c)
			}
		}
	}
	if d.Sort.Period > 0 {
		periods[d.Sort.Period] = true
	}
	// The fields of each number of days, and which the condition reads of the
	// bars before the day (wanted).
	type period struct {
		n                               int
		sma, bias, ema, rsi, atr, ratio string
		averages, emas, rsis, atrs, pct bool
	}
	named := []period{}
	for n := range periods {
		p := period{n: n, sma: periodKey("sma", n), bias: periodKey("bias", n), ema: periodKey("ema", n), rsi: periodKey("rsi", n), atr: periodKey("atr", n), ratio: periodKey("volume_ratio_pct", n)}
		// MACD reads the averages of 12 and 26 days on every bar.
		p.averages, p.emas, p.rsis = want.before(p.sma, p.bias), n == 12 || n == 26 || want.before(p.ema), want.before(p.rsi)
		p.atrs, p.pct = want.before(p.atr), want.before(p.ratio)
		named = append(named, p)
	}
	volumeRatio, defaults := want.before("volume_ratio", "volume_ratio_pct"), want.before("sma", "ema", "bias", "rsi", "atr")
	squeezes := want.before("squeeze")
	// The bands of the days before count for the horns and for the squeeze,
	// which ranks 120 of them.
	bands := includeHorns || len(bars) >= 139 || want.before("boll_middle", "boll_upper", "boll_lower", "boll_position", "ma20_slope", "boll_bull_horn", "boll_bear_horn", "bandwidth", "bandwidth_lower", "squeeze")
	closes, highs, lows, volumes, widths := []float64{}, []float64{}, []float64{}, []float64{}, []float64{}
	emas := map[int]*ema{}
	gains, losses, trs := map[int]*ema{}, map[int]*ema{}, map[int]*ema{}
	k, dv := 50., 50.
	sig := ema{n: 9}
	var previousUpper, previousLower float64
	havePreviousBands := false
	reset := func() {
		havePreviousBands = false
		closes = nil
		highs = nil
		lows = nil
		volumes = nil
		widths = nil
		k = 50
		dv = 50
		sig = ema{n: 9}
		for n := range periods {
			emas[n] = &ema{n: n}
			gains[n] = &ema{n: n}
			losses[n] = &ema{n: n}
			trs[n] = &ema{n: n}
		}
	}
	reset()
	for i := range bars {
		b := &bars[i]
		if b.Values == nil {
			b.Values = map[string]any{}
		}
		m, day := b.Values, i >= want.day()
		if b.Gap {
			reset()
		}
		if b.ConfirmedZero || b.Untraded {
			continue
		}
		if b.Close <= 0 || b.Low <= 0 || b.High < b.Low || b.Close < b.Low || b.Close > b.High {
			reset()
			continue
		}
		m["open"] = b.Open
		m["high"] = b.High
		m["low"] = b.Low
		m["close"] = b.Close
		m["volume_lots"] = b.Volume / 1000
		previous := 0.
		if len(closes) > 0 {
			previous = closes[len(closes)-1]
		}
		if len(volumes) >= 20 && (day || volumeRatio) {
			m["volume_ratio"] = ratio(b.Volume, mean(volumes[len(volumes)-20:]))
		}
		for _, p := range named {
			if len(volumes) >= p.n && (day || p.pct) {
				m[p.ratio] = ratio(b.Volume, mean(volumes[len(volumes)-p.n:]))
			}
		}
		m["volume_ratio_pct"] = m["volume_ratio"]
		closes = append(closes, b.Close)
		highs = append(highs, b.High)
		lows = append(lows, b.Low)
		volumes = append(volumes, b.Volume)
		for _, p := range named {
			n := p.n
			if len(closes) >= n && (day || p.averages) {
				v := mean(closes[len(closes)-n:])
				m[p.sma] = v
				m[p.bias] = b.Close/v - 1
			}
			if v := emas[n].next(b.Close); day || p.emas {
				put(m, p.ema, v)
			}
			// Wilder smoothing: SMA seed, then alpha=1/n (EMA equivalent period 2n-1).
			if previous > 0 {
				g := math.Max(0, b.Close-previous)
				l := math.Max(0, previous-b.Close)
				tr := math.Max(b.High-b.Low, math.Max(math.Abs(b.High-previous), math.Abs(b.Low-previous)))
				wilder := func(e *ema, v float64) *float64 {
					if e.value != nil {
						*e.value += (v - *e.value) / float64(n)
						return e.value
					}
					return e.next(v)
				}
				ag := wilder(gains[n], g)
				al := wilder(losses[n], l)
				if v := wilder(trs[n], tr); day || p.atrs {
					put(m, p.atr, v)
				}
				if ag != nil && al != nil && (day || p.rsis) {
					r := 50.
					if *ag+*al > 0 {
						r = 100 * *ag / (*ag + *al)
					}
					m[p.rsi] = r
				}
			}
		}
		if day || defaults {
			for _, key := range []string{"sma", "ema", "bias"} {
				m[key] = m[periodKey(key, 20)]
			}
			m["rsi"] = m[periodKey("rsi", 14)]
			m["atr"] = m[periodKey("atr", 14)]
		}
		if len(closes) >= 20 && (day || bands) {
			mid, dev := bollinger20(closes)
			m["boll_middle"] = mid
			upper, lower := mid+2*dev, mid-2*dev
			m["boll_upper"], m["boll_lower"] = upper, lower
			// The middle band is 0 and the upper and lower bands are 10 and -10.
			m["boll_position"] = 0.
			if dev > 0 {
				m["boll_position"] = (b.Close - mid) / (2 * dev) * 10
			}
			if len(closes) >= 21 {
				if previous := mean(closes[len(closes)-21 : len(closes)-1]); previous > 0 {
					m["ma20_slope"] = mid/previous - 1
				}
			}
			if includeHorns && !b.Forming {
				if havePreviousBands {
					opening := upper > previousUpper && lower < previousLower
					m["boll_bull_horn"] = opening && b.Close > mid
					m["boll_bear_horn"] = opening && b.Close < mid
				}
				previousUpper, previousLower, havePreviousBands = upper, lower, true
			}
			width := 4 * dev / mid
			// 布林帶寬（國際）: the band's width over the middle band.
			m["bandwidth"] = width
			// 布林帶寬（下軌） (2026-12-18): the width over the lower band; a
			// lower band at or below zero leaves it unknown.
			if lower > 0 {
				m["bandwidth_lower"] = (upper - lower) / lower
			}
			widths = append(widths, width)
			if len(widths) >= 120 && (day || squeezes) {
				w := append([]float64{}, widths[len(widths)-120:]...)
				sort.Float64s(w)
				m["squeeze"] = width <= w[23]
			}
		}
		if len(closes) >= 9 {
			hi, lo := highs[len(highs)-9], lows[len(lows)-9]
			for j := len(closes) - 9; j < len(closes); j++ {
				hi = math.Max(hi, highs[j])
				lo = math.Min(lo, lows[j])
			}
			rsv := 50.
			if hi != lo {
				rsv = (b.Close - lo) / (hi - lo) * 100
			}
			k = k*2/3 + rsv/3
			dv = dv*2/3 + k/3
			m["rsv"] = rsv
			m["k"] = k
			m["d"] = dv
		}
		fast, ok := num(m["ema_12"])
		slow, ok2 := num(m["ema_26"])
		if ok && ok2 {
			dif := fast - slow
			m["dif"] = dif
			if signal := sig.next(dif); signal != nil {
				m["macd_signal"] = *signal
				m["osc"] = dif - *signal
			}
		}
	}
}
