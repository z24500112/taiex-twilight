package research

import (
	"context"
	"time"
	"twstock/internal/store"
)

// poolJudge tells whether a template selects one stock on each day of a
// backtest's range. A screening reads and computes a day's window afresh for
// every day; four years of 2,000 stocks took 40 minutes that way. A field
// that reads a fixed number of days has the same value wherever the reading
// started, so the judge computes the whole range once and answers from it the
// days whose own window it can prove equal. Every other day is screened alone,
// as before: the answers are the same, day by day.
type poolJudge struct {
	s          *store.Store
	sd         ScreenDefinition
	definition Definition
	version    string
	loader     ScreenLoader
	lookback   int
	ranges     map[Instrument]*poolRange
	// spans are the first and last day asked of each instrument.
	spans map[Instrument][2]string
}

// poolRange is a stock's whole range, computed once.
type poolRange struct {
	bars []Bar
	at   map[string]int
	// uneven counts the bars before each index that a window may not hold.
	uneven []int
}

// loadKey is what a stock's figures depend on: not its capital, which only
// decides whether the template's scope holds it.
func loadKey(inst Instrument) Instrument {
	inst.PaidCapital, inst.CapitalDate, inst.CapitalTier = nil, "", ""
	return inst
}

func newPoolJudge(s *store.Store, sd ScreenDefinition, version, symbol string, dates []string, stock *poolStock) *poolJudge {
	j := &poolJudge{s: s, sd: sd, definition: sd.Research(), version: version, loader: NewScreenLoader(s, symbol, dates[stock.days[len(stock.days)-1].date]), ranges: map[Instrument]*poolRange{}, spans: map[Instrument][2]string{}}
	if len(stock.days) > 1 && !sd.HasIntraday() && len(sd.TextScripts()) == 0 {
		j.lookback = poolLookback(j.definition, version)
	}
	for _, day := range stock.days {
		key, date := loadKey(stock.variants[day.variant]), dates[day.date]
		span, ok := j.spans[key]
		if !ok {
			span[0] = date
		}
		span[1] = date
		j.spans[key] = span
	}
	return j
}

// poolLookback is the days before a day that its values can read; 0 when they
// have no such bound: an average with a memory, a streak, or the horns, which
// count their own days.
func poolLookback(d Definition, version string) int {
	if p2Horns(version) && d.HornLookback > 0 {
		fields := NeededFields(d)
		if fields["boll_bull_horn"] || fields["boll_bear_horn"] {
			return 0
		}
	}
	return ScreenLookback(d)
}

// rangeSource starts the range's rows where its first day's own window starts.
type rangeSource struct {
	*screenCache
	first string
}

func (r rangeSource) screenStart(ctx context.Context, symbol, end string, lookback int, horn bool, fallback string) (string, error) {
	return r.screenCache.screenStart(ctx, symbol, r.first, lookback, horn, fallback)
}

func (j *poolJudge) rangeOf(ctx context.Context, key Instrument) (*poolRange, error) {
	if r, ok := j.ranges[key]; ok {
		return r, nil
	}
	span := j.spans[key]
	input, err := load(ctx, j.s, rangeSource{j.loader.cache, span[0]}, j.definition, key, span[0], span[1], true, j.version)
	if err != nil {
		return nil, err
	}
	if key.Kind == "etf" {
		dropStockFields(input.Daily)
	}
	valued := needsValuation(j.definition)
	r := &poolRange{bars: input.Daily, at: make(map[string]int, len(input.Daily)), uneven: make([]int, len(input.Daily)+1)}
	for i := range r.bars {
		r.at[r.bars[i].Date] = i
		r.uneven[i+1] = r.uneven[i]
		if !evenBar(&r.bars[i], valued) {
			r.uneven[i+1]++
		}
	}
	j.ranges[key] = r
	return r, nil
}

// evenBar is a day of ordinary trading: one that every window counts as a day
// and no indicator passes over or starts again at. valued also wants the day's
// stored valuation, which a day screened alone derives where it is not there.
func evenBar(b *Bar, valued bool) bool {
	if b.Gap || b.MissingPriceRow || b.ConfirmedZero || b.Untraded || b.VolumeMissing || b.VolumeGap || b.Forming || b.Values["suspended"] == true {
		return false
	}
	if b.Close <= 0 || b.Low <= 0 || b.High < b.Low || b.Close < b.Low || b.Close > b.High {
		return false
	}
	return !valued || b.FieldInfo[valuationFields[0].id].Reason != valuationAbsent
}

// status is the screening's answer for the stock on date.
func (j *poolJudge) status(ctx context.Context, inst Instrument, date string) (string, error) {
	if inst.Market == "unknown" || inst.Listed != "" && inst.Listed > date || inst.Delisted != "" && inst.Delisted <= date {
		return "unknown", nil
	}
	if j.lookback > 0 {
		r, err := j.rangeOf(ctx, loadKey(inst))
		if err != nil {
			return "", err
		}
		if i, ok := r.at[date]; ok {
			if r.window(i, j.lookback) {
				switch result := Evaluate(j.sd.Condition, r.bars, i).Result; {
				case result == nil:
					return "unknown", nil
				case *result:
					return "matched", nil
				}
				return "unmatched", nil
			}
			if dayRulesOut(j.sd.Condition, r.bars, i) {
				return "unmatched", nil
			}
		}
	}
	var input Input
	var err error
	if len(j.spans) == 1 && j.spans[loadKey(inst)][0] == j.spans[loadKey(inst)][1] {
		input, err = LoadScreenVersion(ctx, j.s, j.definition, inst, date, j.version)
	} else {
		input, err = j.loader.Load(ctx, j.definition, inst, date, j.version)
	}
	if err != nil {
		return "", err
	}
	status, _ := ScreenEvaluate(j.sd, input, date)["status"].(string)
	return status, nil
}

// window tells whether bar i and the lookback bars before it are all days of
// ordinary trading: the rows, and only those, a screening of the day reads.
func (r *poolRange) window(i, lookback int) bool {
	from := i - lookback
	if from < 0 || r.uneven[i+1] != r.uneven[from] {
		return false
	}
	day, _ := time.Parse("2006-01-02", r.bars[i].Date)
	return r.bars[from].Date > day.AddDate(0, 0, -2000).Format("2006-01-02")
}

// dayFields are read from the day's own row, whatever the days before it.
var dayFields = map[string]bool{"amount": true, "change_rate": true, "amplitude": true}

// dayRulesOut tells whether the day's own row makes c false, whatever the
// days before it: then so it is in the day's own window.
func dayRulesOut(c Condition, bars []Bar, i int) bool {
	switch c.Op {
	case "and":
		for _, child := range c.Children {
			if dayRulesOut(child, bars, i) {
				return true
			}
		}
		return false
	case "or":
		for _, child := range c.Children {
			if !dayRulesOut(child, bars, i) {
				return false
			}
		}
		return len(c.Children) > 0
	case "gt", "gte", "lt", "lte", "between":
	default:
		return false
	}
	for _, o := range []Operand{c.Left, c.Right} {
		if o.Field != "" && (!dayFields[o.Field] || o.Lag != 0 || o.Aggregate != "") {
			return false
		}
	}
	result := Evaluate(c, bars, i).Result
	return result != nil && !*result
}
