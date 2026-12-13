package research

import (
	"context"
	"encoding/json"
	"math"
	"sort"
	"time"
	"twstock/internal/store"
)

// BacktestAnalysis is what 回測結果 shows beyond the performance: the
// equity against the market, the worst drawdown, the months, each round
// trip, the positions left open and why orders were not filled. It is
// computed from a backtest's saved steps and changes nothing.
type BacktestAnalysis struct {
	Series      []AnalysisPoint     `json:"series"`
	Benchmarks  []Benchmark         `json:"benchmarks"`
	Volatility  *float64            `json:"volatility"`
	Exposure    *float64            `json:"exposure"`
	Drawdown    DrawdownSpan        `json:"drawdown"`
	Trades      TradeStats          `json:"trades"`
	RoundTrips  []RoundTrip         `json:"round_trips"`
	Open        []OpenPosition      `json:"open_positions"`
	Months      []MonthReturn       `json:"months"`
	Histogram   []ReturnBin         `json:"histogram"`
	Reasons     []ReasonSummary     `json:"exit_reasons"`
	// Sets sum the round trips by the condition set they entered by, when
	// the strategy has several (research-v13).
	Sets []SetSummary `json:"sets,omitempty"`
	// Pool is a screened pool's selection (research-v15).
	Pool *PoolSummary `json:"pool,omitempty"`
	// HoldAdd sums up the adds and the holds kept past their days, when any.
	HoldAdd *HoldAddSummary `json:"hold_add,omitempty"`
	Gains       []StockContribution `json:"top_gains"`
	Losses      []StockContribution `json:"top_losses"`
	Diagnostics []DiagnosticSummary `json:"diagnostics"`
}

// AnalysisPoint is a day's return since the start, drawdown from the peak,
// share of the equity in stocks, and each benchmark's return since the day
// before the first.
type AnalysisPoint struct {
	Date       string              `json:"date"`
	Return     float64             `json:"return"`
	Drawdown   float64             `json:"drawdown"`
	Exposure   float64             `json:"exposure"`
	Benchmarks map[string]*float64 `json:"benchmarks"`
}

// Benchmark is a market's total return index over the backtest: Return is
// nil where the index has no data for the span.
type Benchmark struct {
	Symbol string   `json:"symbol"`
	Name   string   `json:"name"`
	Return *float64 `json:"return"`
	Excess *float64 `json:"excess"`
}

// DrawdownSpan is the deepest fall from a peak: Peak is empty where the peak
// was the starting cash, Recovered where the equity never came back; Days
// counts the steps from the peak to the recovery or the end.
type DrawdownSpan struct {
	Depth     float64 `json:"depth"`
	Peak      string  `json:"peak"`
	Trough    string  `json:"trough"`
	Recovered string  `json:"recovered"`
	Days      int     `json:"days"`
}

type TradeStats struct {
	Closed          int        `json:"closed"`
	Wins            int        `json:"wins"`
	Losses          int        `json:"losses"`
	WinRate         *float64   `json:"win_rate"`
	AverageReturn   *float64   `json:"average_return"`
	AverageWin      *float64   `json:"average_win"`
	AverageLoss     *float64   `json:"average_loss"`
	Payoff          *float64   `json:"payoff"`
	Expectancy      *float64   `json:"expectancy"`
	Best            *RoundTrip `json:"best"`
	Worst           *RoundTrip `json:"worst"`
	LongestWins     int        `json:"longest_wins"`
	LongestLosses   int        `json:"longest_losses"`
	AverageHeldDays *float64   `json:"average_held_days"`
}

// RoundTrip is a stock bought and sold again: Profit after both sides' fees
// and the tax, with any dividend received; Return is Profit over Cost.
type RoundTrip struct {
	Symbol     string  `json:"symbol"`
	Name       string  `json:"name"`
	Signal     string  `json:"signal"`
	Entry      string  `json:"entry"`
	Exit       string  `json:"exit"`
	ExitSignal string  `json:"exit_signal"`
	Shares     float64 `json:"shares"`
	EntryPrice float64 `json:"entry_price"`
	ExitPrice  float64 `json:"exit_price"`
	Cost       float64 `json:"cost"`
	Fees       float64 `json:"fees"`
	Profit     float64 `json:"profit"`
	Return     float64 `json:"return"`
	HeldDays   int     `json:"held_days"`
	Reason     string  `json:"reason"`
	// Set is the condition set the trip entered by, named when there are
	// several.
	Set     int    `json:"set"`
	SetName string `json:"set_name,omitempty"`
	// Adds counts the purchases added to the first; Extended: kept past
	// its hold days by its hold condition (research-v16).
	Adds     int  `json:"adds,omitempty"`
	Extended bool `json:"extended,omitempty"`
}

// HoldAddSummary compares the round trips added to, and those kept past
// their hold days, with the rest (research-v16).
type HoldAddSummary struct {
	Added          int      `json:"added"`
	Adds           int      `json:"adds"`
	AddedReturn    *float64 `json:"added_return"`
	NotAddedReturn *float64 `json:"not_added_return"`
	Extended       int      `json:"extended"`
	ExtendedReturn *float64 `json:"extended_return"`
	OtherReturn    *float64 `json:"other_return"`
}

// SetSummary is a condition set's round trips.
type SetSummary struct {
	Set           int     `json:"set"`
	Name          string  `json:"name"`
	Count         int     `json:"count"`
	Wins          int     `json:"wins"`
	WinRate       float64 `json:"win_rate"`
	AverageReturn float64 `json:"average_return"`
	AverageDays   float64 `json:"average_days"`
	Profit        float64 `json:"profit"`
	// Added and Extended count the trips added to, and kept past their hold
	// days (research-v16).
	Added    int `json:"added,omitempty"`
	Extended int `json:"extended,omitempty"`
}

// OpenPosition is valued at its last valid price, before the fee and tax a
// sale would cost.
type OpenPosition struct {
	Symbol     string  `json:"symbol"`
	Name       string  `json:"name"`
	Entry      string  `json:"entry"`
	Signal     string  `json:"signal"`
	Shares     float64 `json:"shares"`
	EntryPrice float64 `json:"entry_price"`
	LastPrice  float64 `json:"last_price"`
	Cost       float64 `json:"cost"`
	Value      float64 `json:"value"`
	Profit     float64 `json:"profit"`
	Return     float64 `json:"return"`
	Days       int     `json:"days"`
	Adds       int     `json:"adds,omitempty"`
	Extended   bool    `json:"extended,omitempty"`
}

type MonthReturn struct {
	Month  string  `json:"month"`
	Return float64 `json:"return"`
}

// ReturnBin counts the round trips whose return is from From up to To; an
// open end is nil.
type ReturnBin struct {
	From  *float64 `json:"from"`
	To    *float64 `json:"to"`
	Count int      `json:"count"`
	Wins  int      `json:"wins"`
}

type ReasonSummary struct {
	Reason        string  `json:"reason"`
	Count         int     `json:"count"`
	Wins          int     `json:"wins"`
	WinRate       float64 `json:"win_rate"`
	AverageReturn float64 `json:"average_return"`
	Profit        float64 `json:"profit"`
}

type StockContribution struct {
	Symbol string  `json:"symbol"`
	Name   string  `json:"name"`
	Trades int     `json:"trades"`
	Profit float64 `json:"profit"`
}

type DiagnosticSummary struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	Count   int    `json:"count"`
	Symbols int    `json:"symbols"`
}

// The benchmarks: the total return indices, dividends reinvested.
var analysisBenchmarks = []struct{ symbol, name string }{{"TAIEX", "加權含息報酬指數"}, {"TPEx", "櫃買含息報酬指數"}}

type indexPoint struct {
	date  string
	price float64
}

type analysisInput struct {
	initial   float64
	start     string
	steps     []Step
	positions map[string]Position
	names     map[string]string
	indices   map[string][]indexPoint
	// sets name the strategy's condition sets, when it has several.
	sets []string
}

// AnalyzeBacktest reads a backtest's steps, its open positions, the stocks'
// names, the benchmarks and the diagnostics, and analyzes them.
func AnalyzeBacktest(ctx context.Context, s *store.Store, run int64) (BacktestAnalysis, error) {
	in := analysisInput{names: map[string]string{}, indices: map[string][]indexPoint{}, positions: map[string]Position{}}
	var definition Definition
	var positions []byte
	if err := s.DB.QueryRow(ctx, `SELECT b.start_date::text,v.definition,COALESCE(b.result->'positions','{}') FROM backtests b
		JOIN strategy_versions v ON v.id=b.version_id WHERE b.id=$1`, run).Scan(&in.start, &definition, &positions); err != nil {
		return BacktestAnalysis{}, err
	}
	in.initial = definition.InitialCash
	if sets := definition.ConditionSets(); len(sets) > 1 {
		for _, set := range sets {
			in.sets = append(in.sets, set.Name)
		}
	}
	json.Unmarshal(positions, &in.positions)
	rows, err := s.DB.Query(ctx, `SELECT equity,trades FROM backtest_steps WHERE run_id=$1 ORDER BY step_key`, run)
	if err != nil {
		return BacktestAnalysis{}, err
	}
	for rows.Next() {
		var equity, trades []byte
		if err = rows.Scan(&equity, &trades); err != nil {
			rows.Close()
			return BacktestAnalysis{}, err
		}
		var step Step
		json.Unmarshal(equity, &step.Equity)
		json.Unmarshal(trades, &step.Trades)
		in.steps = append(in.steps, step)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return BacktestAnalysis{}, err
	}
	symbols := []string{}
	for _, step := range in.steps {
		for _, t := range step.Trades {
			symbols = append(symbols, t.Symbol)
		}
	}
	for symbol := range in.positions {
		symbols = append(symbols, symbol)
	}
	names, err := s.DB.Query(ctx, `SELECT symbol,name FROM instruments WHERE symbol=ANY($1)`, symbols)
	if err != nil {
		return BacktestAnalysis{}, err
	}
	for names.Next() {
		var symbol, name string
		if err = names.Scan(&symbol, &name); err != nil {
			names.Close()
			return BacktestAnalysis{}, err
		}
		in.names[symbol] = name
	}
	names.Close()
	if len(in.steps) > 0 {
		first, _ := time.Parse("2006-01-02", in.steps[0].Equity.Date[:10])
		indices, err := s.DB.Query(ctx, `SELECT symbol,date::text,(payload->>'price')::float8 FROM dataset_records
			WHERE dataset='TaiwanStockTotalReturnIndex' AND symbol=ANY($1) AND date BETWEEN $2::date AND $3::date AND payload->>'price' IS NOT NULL ORDER BY symbol,date`,
			[]string{"TAIEX", "TPEx"}, first.AddDate(0, 0, -20).Format("2006-01-02"), in.steps[len(in.steps)-1].Equity.Date[:10])
		if err != nil {
			return BacktestAnalysis{}, err
		}
		for indices.Next() {
			var symbol string
			var p indexPoint
			if err = indices.Scan(&symbol, &p.date, &p.price); err != nil {
				indices.Close()
				return BacktestAnalysis{}, err
			}
			in.indices[symbol] = append(in.indices[symbol], p)
		}
		indices.Close()
	}
	a := analyzeBacktest(in)
	if definition.Screen != nil {
		pool, err := poolSummary(ctx, s, run, definition)
		if err != nil {
			return a, err
		}
		a.Pool = pool
	}
	diagnostics, err := s.DB.Query(ctx, `SELECT d->>'code',min(d->>'message'),count(*),count(DISTINCT d->>'symbol')
		FROM backtest_steps s, jsonb_array_elements(s.diagnostics) d WHERE s.run_id=$1 GROUP BY 1 ORDER BY 3 DESC,1`, run)
	if err != nil {
		return a, err
	}
	defer diagnostics.Close()
	for diagnostics.Next() {
		var d DiagnosticSummary
		if err = diagnostics.Scan(&d.Code, &d.Message, &d.Count, &d.Symbols); err != nil {
			return a, err
		}
		a.Diagnostics = append(a.Diagnostics, d)
	}
	return a, diagnostics.Err()
}

func ptrf(v float64) *float64 { return &v }

func analyzeBacktest(in analysisInput) BacktestAnalysis {
	a := BacktestAnalysis{Series: []AnalysisPoint{}, Benchmarks: []Benchmark{}, RoundTrips: []RoundTrip{}, Open: []OpenPosition{},
		Months: []MonthReturn{}, Histogram: []ReturnBin{}, Reasons: []ReasonSummary{}, Gains: []StockContribution{}, Losses: []StockContribution{},
		Diagnostics: []DiagnosticSummary{}}
	if in.initial <= 0 {
		return a
	}
	// The equity, its drawdown and the benchmarks, day by day.
	bases := map[string]float64{}
	cursors := map[string]int{}
	if len(in.steps) > 0 {
		first := in.steps[0].Equity.Date[:10]
		for _, b := range analysisBenchmarks {
			for _, p := range in.indices[b.symbol] {
				// The close before the first day; the first day's close if none.
				if p.date < first || bases[b.symbol] == 0 {
					bases[b.symbol] = p.price
				}
				if p.date >= first {
					break
				}
			}
		}
	}
	peak, peakDate := in.initial, ""
	worst := DrawdownSpan{}
	previous := in.initial
	returns := []float64{}
	exposure := 0.
	monthEnd := map[string]float64{}
	months := []string{}
	for _, step := range in.steps {
		e := step.Equity
		date := e.Date[:10]
		if e.Equity > peak {
			peak, peakDate = e.Equity, date
		}
		drawdown := e.Equity/peak - 1
		if drawdown < worst.Depth {
			worst = DrawdownSpan{Depth: drawdown, Peak: peakDate, Trough: date}
		}
		point := AnalysisPoint{Date: date, Return: e.Equity/in.initial - 1, Drawdown: drawdown, Benchmarks: map[string]*float64{}}
		if e.Equity > 0 {
			point.Exposure = (e.Equity - e.Cash) / e.Equity
		}
		exposure += point.Exposure
		for _, b := range analysisBenchmarks {
			base := bases[b.symbol]
			points := in.indices[b.symbol]
			i := cursors[b.symbol]
			for i+1 < len(points) && points[i+1].date <= date {
				i++
			}
			cursors[b.symbol] = i
			if base > 0 && i < len(points) && points[i].date <= date {
				point.Benchmarks[b.symbol] = ptrf(points[i].price/base - 1)
			} else {
				point.Benchmarks[b.symbol] = nil
			}
		}
		a.Series = append(a.Series, point)
		if previous > 0 {
			returns = append(returns, e.Equity/previous-1)
		}
		previous = e.Equity
		month := date[:7]
		if _, seen := monthEnd[month]; !seen {
			months = append(months, month)
		}
		monthEnd[month] = e.Equity
	}
	// The recovery from the deepest drawdown: the first day back at its peak.
	if worst.Depth < 0 {
		level := in.initial
		started := worst.Peak == ""
		days := 0
		for _, step := range in.steps {
			date := step.Equity.Date[:10]
			if date == worst.Peak {
				level, started = step.Equity.Equity, true
				continue
			}
			if !started {
				continue
			}
			days++
			if date > worst.Trough && step.Equity.Equity >= level {
				worst.Recovered = date
				break
			}
		}
		worst.Days = days
	}
	a.Drawdown = worst
	if len(a.Series) > 0 {
		a.Exposure = ptrf(exposure / float64(len(a.Series)))
	}
	if len(returns) > 1 {
		mean := 0.
		for _, r := range returns {
			mean += r
		}
		mean /= float64(len(returns))
		variance := 0.
		for _, r := range returns {
			variance += (r - mean) * (r - mean)
		}
		a.Volatility = ptrf(math.Sqrt(variance/float64(len(returns)-1)) * math.Sqrt(252))
	}
	before := in.initial
	for _, month := range months {
		a.Months = append(a.Months, MonthReturn{Month: month, Return: monthEnd[month]/before - 1})
		before = monthEnd[month]
	}
	if len(a.Series) > 0 {
		last := a.Series[len(a.Series)-1]
		for _, b := range analysisBenchmarks {
			bench := Benchmark{Symbol: b.symbol, Name: b.name}
			if r := last.Benchmarks[b.symbol]; r != nil {
				bench.Return = ptrf(*r)
				bench.Excess = ptrf(last.Return - *r)
			}
			a.Benchmarks = append(a.Benchmarks, bench)
		}
	}

	// Round trips: a stock holds one position at a time. A sale closes it
	// from its first purchase, its adds (research-v16) summed in.
	type opened struct {
		buy                Trade
		shares, cost, fees float64
		adds               int
	}
	open := map[string]opened{}
	for _, step := range in.steps {
		for _, t := range step.Trades {
			if t.Side == "buy" {
				if o, ok := open[t.Symbol]; ok && t.Add {
					o.shares, o.cost, o.fees, o.adds = o.shares+t.Shares, o.cost+t.Shares*t.Price+t.Fee, o.fees+t.Fee, o.adds+1
					open[t.Symbol] = o
					continue
				}
				open[t.Symbol] = opened{buy: t, shares: t.Shares, cost: t.Shares*t.Price + t.Fee, fees: t.Fee}
				continue
			}
			o, ok := open[t.Symbol]
			if !ok || t.Profit == nil {
				continue
			}
			delete(open, t.Symbol)
			buy, cost := o.buy, o.cost
			price := buy.Price
			if o.adds > 0 {
				price = (cost - o.fees) / o.shares
			}
			trip := RoundTrip{Symbol: t.Symbol, Name: in.names[t.Symbol], Signal: buy.Signal, Entry: buy.Key, Exit: t.Key, ExitSignal: t.Signal,
				Shares: t.Shares, EntryPrice: price, ExitPrice: t.Price, Cost: cost, Fees: o.fees + t.Fee + t.Tax,
				Profit: *t.Profit, HeldDays: t.HeldDays, Reason: t.Reason, Set: buy.Set, Adds: o.adds, Extended: t.Extended}
			if buy.Set < len(in.sets) {
				trip.SetName = in.sets[buy.Set]
			}
			if cost > 0 {
				trip.Return = trip.Profit / cost
			}
			a.RoundTrips = append(a.RoundTrips, trip)
		}
	}
	a.Trades = tradeStats(a.RoundTrips)
	a.Histogram = returnBins(a.RoundTrips)
	a.Reasons = reasonSummaries(a.RoundTrips)
	a.HoldAdd = holdAddSummary(a.RoundTrips)
	a.Sets = setSummaries(a.RoundTrips, in.sets)
	a.Gains, a.Losses = contributions(a.RoundTrips, in.names)
	for symbol, p := range in.positions {
		value := p.Shares * p.LastPrice
		o := OpenPosition{Symbol: symbol, Name: in.names[symbol], Entry: p.EntryKey, Signal: p.SignalKey, Shares: p.Shares, EntryPrice: p.EntryPrice,
			LastPrice: p.LastPrice, Cost: p.Cost, Value: value, Profit: value + p.Income - p.Cost, Days: p.Days, Adds: p.Adds, Extended: p.Extended}
		if p.Cost > 0 {
			o.Return = o.Profit / p.Cost
		}
		a.Open = append(a.Open, o)
	}
	sort.Slice(a.Open, func(i, j int) bool { return a.Open[i].Entry < a.Open[j].Entry || a.Open[i].Entry == a.Open[j].Entry && a.Open[i].Symbol < a.Open[j].Symbol })
	return a
}

func tradeStats(trips []RoundTrip) TradeStats {
	s := TradeStats{Closed: len(trips)}
	if len(trips) == 0 {
		return s
	}
	var returns, winReturns, lossReturns, winProfit, lossProfit, profit, held float64
	run, losing := 0, false
	for i := range trips {
		t := &trips[i]
		returns += t.Return
		profit += t.Profit
		held += float64(t.HeldDays)
		win := t.Profit > 0
		if win {
			s.Wins++
			winReturns += t.Return
			winProfit += t.Profit
		} else {
			s.Losses++
			lossReturns += t.Return
			lossProfit += t.Profit
		}
		if i == 0 || win == losing {
			run = 0
		}
		losing = !win
		run++
		if win && run > s.LongestWins {
			s.LongestWins = run
		}
		if !win && run > s.LongestLosses {
			s.LongestLosses = run
		}
		if s.Best == nil || t.Profit > s.Best.Profit {
			s.Best = t
		}
		if s.Worst == nil || t.Profit < s.Worst.Profit {
			s.Worst = t
		}
	}
	n := float64(len(trips))
	s.WinRate = ptrf(float64(s.Wins) / n)
	s.AverageReturn = ptrf(returns / n)
	s.Expectancy = ptrf(profit / n)
	s.AverageHeldDays = ptrf(held / n)
	if s.Wins > 0 {
		s.AverageWin = ptrf(winReturns / float64(s.Wins))
	}
	if s.Losses > 0 {
		s.AverageLoss = ptrf(lossReturns / float64(s.Losses))
	}
	if s.Wins > 0 && s.Losses > 0 && lossProfit < 0 {
		s.Payoff = ptrf((winProfit / float64(s.Wins)) / (-lossProfit / float64(s.Losses)))
	}
	best, worst := *s.Best, *s.Worst
	s.Best, s.Worst = &best, &worst
	return s
}

// returnBins are 2% wide from -20% to 20%, with the returns beyond them in
// two open bins.
func returnBins(trips []RoundTrip) []ReturnBin {
	bins := []ReturnBin{{To: ptrf(-.2)}}
	for edge := -20; edge < 20; edge += 2 {
		bins = append(bins, ReturnBin{From: ptrf(float64(edge) / 100), To: ptrf(float64(edge+2) / 100)})
	}
	bins = append(bins, ReturnBin{From: ptrf(.2)})
	for _, t := range trips {
		i := 0
		switch {
		case t.Return < -.2:
			i = 0
		case t.Return >= .2:
			i = len(bins) - 1
		default:
			i = 1 + min(19, int(math.Floor((t.Return+.2)/.02+1e-9)))
		}
		bins[i].Count++
		if t.Profit > 0 {
			bins[i].Wins++
		}
	}
	return bins
}

func reasonSummaries(trips []RoundTrip) []ReasonSummary {
	by := map[string]*ReasonSummary{}
	order := []string{}
	for _, t := range trips {
		r := by[t.Reason]
		if r == nil {
			r = &ReasonSummary{Reason: t.Reason}
			by[t.Reason] = r
			order = append(order, t.Reason)
		}
		r.Count++
		r.Profit += t.Profit
		r.AverageReturn += t.Return
		if t.Profit > 0 {
			r.Wins++
		}
	}
	out := []ReasonSummary{}
	for _, reason := range order {
		r := *by[reason]
		r.WinRate = float64(r.Wins) / float64(r.Count)
		r.AverageReturn /= float64(r.Count)
		out = append(out, r)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Count > out[j].Count })
	return out
}

// contributions are the ten stocks that earned most and the ten that lost
// most over their round trips.
func contributions(trips []RoundTrip, names map[string]string) (gains, losses []StockContribution) {
	by := map[string]*StockContribution{}
	for _, t := range trips {
		c := by[t.Symbol]
		if c == nil {
			c = &StockContribution{Symbol: t.Symbol, Name: names[t.Symbol]}
			by[t.Symbol] = c
		}
		c.Trades++
		c.Profit += t.Profit
	}
	gains, losses = []StockContribution{}, []StockContribution{}
	for _, c := range by {
		if c.Profit > 0 {
			gains = append(gains, *c)
		} else if c.Profit < 0 {
			losses = append(losses, *c)
		}
	}
	sort.Slice(gains, func(i, j int) bool {
		return gains[i].Profit > gains[j].Profit || gains[i].Profit == gains[j].Profit && gains[i].Symbol < gains[j].Symbol
	})
	sort.Slice(losses, func(i, j int) bool {
		return losses[i].Profit < losses[j].Profit || losses[i].Profit == losses[j].Profit && losses[i].Symbol < losses[j].Symbol
	})
	return gains[:min(10, len(gains))], losses[:min(10, len(losses))]
}

// setSummaries sum the round trips by condition set, every set of a strategy
// with several listed, in order, a set without trips with a count of 0.
func setSummaries(trips []RoundTrip, names []string) []SetSummary {
	if len(names) < 2 {
		return nil
	}
	out := make([]SetSummary, len(names))
	for i, name := range names {
		out[i] = SetSummary{Set: i, Name: name}
	}
	for _, t := range trips {
		if t.Set < 0 || t.Set >= len(out) {
			continue
		}
		s := &out[t.Set]
		s.Count++
		s.Profit += t.Profit
		s.AverageReturn += t.Return
		s.AverageDays += float64(t.HeldDays)
		if t.Profit > 0 {
			s.Wins++
		}
		if t.Adds > 0 {
			s.Added++
		}
		if t.Extended {
			s.Extended++
		}
	}
	for i := range out {
		if n := float64(out[i].Count); n > 0 {
			out[i].WinRate = float64(out[i].Wins) / n
			out[i].AverageReturn /= n
			out[i].AverageDays /= n
		}
	}
	return out
}

// holdAddSummary compares the round trips added to and kept past their hold
// days with the rest; nil when none was.
func holdAddSummary(trips []RoundTrip) *HoldAddSummary {
	out := HoldAddSummary{}
	var added, notAdded, extended, other []float64
	for _, t := range trips {
		if t.Adds > 0 {
			out.Added++
			out.Adds += t.Adds
			added = append(added, t.Return)
		} else {
			notAdded = append(notAdded, t.Return)
		}
		if t.Extended {
			out.Extended++
			extended = append(extended, t.Return)
		} else {
			other = append(other, t.Return)
		}
	}
	if out.Added == 0 && out.Extended == 0 {
		return nil
	}
	average := func(v []float64) *float64 {
		if len(v) == 0 {
			return nil
		}
		m := mean(v)
		return &m
	}
	out.AddedReturn, out.NotAddedReturn = average(added), average(notAdded)
	out.ExtendedReturn, out.OtherReturn = average(extended), average(other)
	return &out
}
