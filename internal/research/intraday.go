package research

import (
	"sort"
	"time"
	"twstock/internal/realtime"
)

// Signal keys are the END of completed bars, not their opening timestamp.
func MinuteSignals(in Input, d Definition) []Bar {
	version := in.Engine
	if version == "" {
		version = EngineVersion
	}
	now := time.Now()
	rows := []realtime.Bar{}
	values := map[string]map[string]any{}
	info := map[string]map[string]ChipFieldInfo{}
	dates := []string{}
	for _, b := range in.Daily {
		dates = append(dates, b.Date)
	}
	for _, b := range in.Minutes {
		t, _ := time.ParseInLocation("2006-01-02T15:04", b.Key, realtime.Taipei)
		v := int64(b.Volume)
		volume := &v
		if b.VolumeMissing && usesChartVolume(version) {
			volume = nil
		}
		rows = append(rows, realtime.Bar{Start: t, End: t.Add(time.Minute), Date: b.Date, Session: "regular", Open: b.Open, High: b.High, Low: b.Low, Close: b.Close, Volume: volume, Source: "official", Revision: b.Revision})
		values[b.Date] = b.Values
		info[b.Date] = b.FieldInfo
	}
	aggregated := realtime.AggregateMarket(rows, d.Interval, now, in.Instrument.Market)
	realtime.MarkHistoryGaps(aggregated, dates, in.Instrument.Market)
	out := []Bar{}
	for _, b := range aggregated {
		m := map[string]any{}
		for k, v := range values[b.Date] {
			f, ok := FieldByID(k)
			if !ok || f.Frequency != "bar" {
				m[k] = v
			}
		}
		barInfo := map[string]ChipFieldInfo{}
		for k, v := range info[b.Date] {
			f, ok := FieldByID(k)
			if !ok || f.Frequency != "bar" {
				barInfo[k] = v
			}
		}
		volume := 0.
		if b.Volume != nil {
			volume = float64(*b.Volume)
		}
		out = append(out, Bar{Key: b.End.In(realtime.Taipei).Format("2006-01-02T15:04"), Date: b.Date, Symbol: in.Instrument.Symbol, Market: in.Instrument.Market, Kind: in.Instrument.Kind, Open: b.Open, High: b.High, Low: b.Low, Close: b.Close, Volume: volume, VolumeMissing: b.Volume == nil || b.Missing, VolumeGap: b.GapBefore, Session: b.Session, Forming: b.Forming || (usesChartVolume(version) && now.Before(b.End)), Revision: b.Revision, Gap: b.Missing || b.GapBefore, Values: m, FieldInfo: barInfo})
		if b.Missing {
			out[len(out)-1].Close = 0
		}
	}
	TechnicalVersion(out, d, version)
	return out
}
func IntradayStep(p *Portfolio, d Definition, inputs map[string]Input, signals map[string][]Bar, date string) Step {
	s := Step{Trades: []Trade{}, Diagnostics: []Diagnostic{}}
	if len(p.Positions) > 0 {
		p.Failed = true
		s.Diagnostics = append(s.Diagnostics, Diagnostic{Key: date, Code: "overnight_position", Message: "當沖前日未平倉，停止回測"})
		finish(p, date, &s)
		return s
	}
	p.Pending = map[string]Order{}
	p.events(date, inputs, &s)
	// Select pool from previous day's known amount, never today's final ranking.
	type rank struct {
		symbol string
		amount float64
	}
	ranks := []rank{}
	for symbol, in := range inputs {
		j := sort.Search(len(in.Daily), func(j int) bool { return in.Daily[j].Date >= date })
		if j < len(in.Daily) && in.Daily[j].Date == date && hasMarket(d, in.Daily[j].Market) {
			amount := number(in.Daily[j].Values["previous_amount"])
			if j > 0 {
				amount = in.Daily[j-1].Amount
			}
			ranks = append(ranks, rank{symbol, amount})
		}
	}
	sort.Slice(ranks, func(i, j int) bool {
		if ranks[i].amount != ranks[j].amount {
			return ranks[i].amount > ranks[j].amount
		}
		return ranks[i].symbol < ranks[j].symbol
	})
	if len(ranks) > d.PoolSize {
		ranks = ranks[:d.PoolSize]
	}
	minuteIndex := map[string]map[string]int{}
	signalIndex := map[string]map[string]int{}
	times := map[string]bool{}
	for _, r := range ranks {
		in := inputs[r.symbol]
		for i, b := range in.Minutes {
			if b.Date != date {
				continue
			}
			if minuteIndex[b.Key] == nil {
				minuteIndex[b.Key] = map[string]int{}
			}
			minuteIndex[b.Key][r.symbol] = i
			times[b.Key] = true
		}
		for i, b := range signals[r.symbol] {
			if b.Date != date {
				continue
			}
			if b.Gap || b.Close <= 0 {
				p.Failed = true
				s.Diagnostics = append(s.Diagnostics, Diagnostic{r.symbol, b.Key, "minute_gap", "官方分鐘資料含未確認缺段，不能以局部資料完成正式回測"})
			}
			if signalIndex[b.Key] == nil {
				signalIndex[b.Key] = map[string]int{}
			}
			signalIndex[b.Key][r.symbol] = i
		}
	}
	if p.Failed {
		finish(p, date, &s)
		return s
	}
	keys := []string{}
	for key := range times {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		clock := clockKey(key)
		// A bar ending at this minute is known immediately before the next open.
		symbols := []string{}
		for symbol := range signalIndex[key] {
			symbols = append(symbols, symbol)
		}
		sort.Strings(symbols)
		for _, symbol := range symbols {
			i := signalIndex[key][symbol]
			series := signals[symbol]
			if series[i].Gap || series[i].Close <= 0 {
				continue
			}
			p.signal(d, series, i, &s, clock < d.LastEntry)
		}
		if clock >= d.Flatten {
			for symbol := range p.Positions {
				p.Pending[symbol] = Order{Symbol: symbol, Sell: true, Signal: date + "T" + d.Flatten, Reason: "當沖定時平倉"}
			}
		}
		for _, o := range orderedOrders(p, d) {
			i, ok := minuteIndex[key][o.Symbol]
			if !ok {
				continue
			}
			if !o.Sell && clock >= d.LastEntry {
				delete(p.Pending, o.Symbol)
				continue
			}
			series := inputs[o.Symbol].Minutes
			b := series[i]
			prev := 0.
			if i > 0 && adjacentMinute(series[i-1], b) {
				prev = series[i-1].Volume
			}
			done := p.execute(d, b, prev, o, &s)
			if done {
				delete(p.Pending, o.Symbol)
			}
		}
		for symbol, i := range minuteIndex[key] {
			if pos, ok := p.Positions[symbol]; ok {
				b := inputs[symbol].Minutes[i]
				if b.Close > 0 {
					pos.LastPrice = b.Close
				}
				pos.Days = 1
				p.Positions[symbol] = pos
			}
		}
	}
	if len(p.Positions) > 0 {
		p.Failed = true
		for symbol := range p.Positions {
			s.Diagnostics = append(s.Diagnostics, Diagnostic{symbol, date, "unclosed_intraday", "當沖未成功平倉；保留持倉、不產生完整績效"})
		}
	}
	p.Pending = map[string]Order{}
	finish(p, date, &s)
	return s
}

func adjacentMinute(a, b Bar) bool {
	if a.Date != b.Date || a.Gap {
		return false
	}
	t, e := time.Parse("2006-01-02T15:04", a.Key)
	return e == nil && t.Add(time.Minute).Format("2006-01-02T15:04") == b.Key
}

type Performance struct {
	TotalReturn     float64  `json:"total_return"`
	AnnualReturn    *float64 `json:"annual_return"`
	MaxDrawdown     float64  `json:"max_drawdown"`
	Sharpe          *float64 `json:"sharpe"`
	WinRate         *float64 `json:"win_rate"`
	ProfitFactor    *float64 `json:"profit_factor"`
	ClosedTrades    int      `json:"closed_trades"`
	AverageHeldDays *float64 `json:"average_held_days"`
	Fees            float64  `json:"fees"`
	OpenPositions   int      `json:"open_positions"`
	Complete        bool     `json:"complete"`
}
