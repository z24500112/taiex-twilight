package research

import (
	"context"
	"errors"
	"fmt"
	"math"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/realtime"
	"twstock/internal/store"
)

// LiveReplay judges a notification rule on a past day the way the day's scans
// did (回放測試; user, 2026-12-23): the quote of each time is put together
// from the day's minutes, and the same LiveLoader and LiveEvaluate judge it.
type LiveReplay struct {
	Date string
	// Source is where the day's minutes come from: official, sampled during
	// the session, or none.
	Source   string
	def      ScreenDefinition
	load     Definition
	inst     Instrument
	loader   *LiveLoader
	day      intradayDay
	previous []intradayDay
	operands []Operand
}

// LiveScan is one scan of a replayed day.
type LiveScan struct {
	Time       string      `json:"time"`
	Open       *float64    `json:"open"`
	High       *float64    `json:"high"`
	Low        *float64    `json:"low"`
	Close      *float64    `json:"close"`
	Volume     *int64      `json:"volume"`
	ChangeRate any         `json:"change_rate"`
	Status     string      `json:"status"`
	Conditions Explanation `json:"conditions"`
}

// NewLiveReplay reads what the scans of date need; days are the market's
// trading days, oldest first, for the volume ratio.
func NewLiveReplay(ctx context.Context, s *store.Store, d ScreenDefinition, inst Instrument, date string, days []string) (*LiveReplay, error) {
	r := &LiveReplay{Date: date, Source: "none", def: d, load: d.Live().Research(), inst: inst, loader: NewLiveLoader(s, inst.Symbol, date), operands: IntradayOperands(d)}
	dates := []string{date}
	for _, o := range r.operands {
		if o.Field == "intraday_volume_ratio" {
			for k := len(days) - 1; k >= 0 && len(dates) <= intradayRatioDays; k-- {
				if days[k] < date {
					dates = append(dates, days[k])
				}
			}
			break
		}
	}
	for i, at := range dates {
		day, source, err := minutesOf(ctx, s.DB, inst.Symbol, at)
		if err != nil {
			return nil, err
		}
		if i > 0 {
			r.previous = append(r.previous, day)
			continue
		}
		r.day, r.Source = day, source
	}
	err := s.DB.QueryRow(ctx, `SELECT COALESCE((SELECT (payload->>'reference_price')::float8 FROM dataset_records WHERE dataset='TaiwanStockPriceLimit' AND symbol=$1 AND date=$2::date AND payload ? 'reference_price' ORDER BY revision DESC LIMIT 1),
		(SELECT (close-change)::float8 FROM prices WHERE symbol=$1 AND date=$2::date AND close>0 AND change IS NOT NULL),
		(SELECT (payload->>'close')::float8-(payload->>'change')::float8 FROM realtime_quotes WHERE symbol=$1 AND trading_date=$2::date),0)`, inst.Symbol, date).Scan(&r.day.reference)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	return r, nil
}

// sampledDay is how many minutes a day's samples need to stand for what its
// scans saw; the session has 266 before the closing auction.
const sampledDay = 240

// minutesOf are a stock's minutes of a day: those sampled from the live
// quotes during the session, which are what the scans read, or the official
// ones when the samples have gaps or are no longer kept. The rule of
// 2026-12-19 told about 440 stocks on 2026-12-21 to 23: a replay fires in
// the same minute for 439 of them.
func minutesOf(ctx context.Context, db screenQuery, symbol, date string) (intradayDay, string, error) {
	const clock = `(extract(hour FROM minute AT TIME ZONE 'Asia/Taipei')*60+extract(minute FROM minute AT TIME ZONE 'Asia/Taipei'))::int`
	const sampled = `SELECT ` + clock + `,open::float8,high::float8,low::float8,close::float8,coalesce(volume,0)::float8,last_total::float8,average::float8 FROM sampled_minutes WHERE symbol=$1 AND date=$2::date AND session='regular' AND NOT missing ORDER BY minute`
	for _, q := range []struct {
		source, sql string
		last        bool
	}{
		{"sampled", sampled, false},
		{"official", `SELECT ` + clock + `,open::float8,high::float8,low::float8,close::float8,coalesce(volume,0)::float8,NULL::float8,NULL::float8 FROM official_minutes WHERE symbol=$1 AND date=$2::date AND session='regular' ORDER BY minute`, false},
		{"sampled", sampled, true},
	} {
		rows, err := db.Query(ctx, q.sql, symbol, date)
		if err != nil {
			return intradayDay{}, "", err
		}
		day := intradayDay{}
		for rows.Next() {
			var b intradayBar
			if err := rows.Scan(&b.minute, &b.open, &b.high, &b.low, &b.close, &b.volume, &b.total, &b.average); err != nil {
				rows.Close()
				return intradayDay{}, "", err
			}
			if b.minute <= intradayClose {
				day.bars = append(day.bars, b)
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return intradayDay{}, "", err
		}
		if len(day.bars) > 0 && (q.source != "sampled" || len(day.bars) >= sampledDay || q.last) {
			// The volume up to a sampled minute is the exchange's own total.
			total := 0.
			for i := range day.bars {
				if b := &day.bars[i]; b.total != nil {
					b.volume = math.Max(0, *b.total-total)
					total = math.Max(total, *b.total)
				}
			}
			return day, q.source, nil
		}
	}
	return intradayDay{reason: "該日沒有分鐘資料"}, "none", nil
}

// quote is the stock's quote as a scan at clock read it, nil before its
// first trade.
func (r *LiveReplay) quote(clock int) *realtime.Quote {
	var q *realtime.Quote
	volume, amount := 0., 0.
	for _, b := range r.day.bars {
		if b.minute >= clock {
			break
		}
		if b.volume <= 0 {
			continue
		}
		if q == nil {
			open, high, low := b.open, b.high, b.low
			q = &realtime.Quote{Symbol: r.inst.Symbol, Name: r.inst.Name, Market: r.inst.Market, Kind: r.inst.Kind, TradingDate: r.Date, Open: &open, High: &high, Low: &low}
		}
		*q.High, *q.Low = math.Max(*q.High, b.high), math.Min(*q.Low, b.low)
		price := b.close
		q.Close = &price
		volume += b.volume
		amount += b.close * b.volume
	}
	if q == nil {
		return nil
	}
	shares := int64(math.Round(volume))
	q.TotalVolume, q.TotalAmount = &shares, &amount
	if r.day.reference > 0 {
		change := math.Round((*q.Close-r.day.reference)*1e4) / 1e4
		q.Change = &change
	}
	return q
}

// Scan judges the rule at a time (HH:MM) of the day.
func (r *LiveReplay) Scan(ctx context.Context, at string) (LiveScan, error) {
	out := LiveScan{Time: at, Status: "unknown"}
	t, err := time.Parse("15:04", at)
	if err != nil {
		return out, fmt.Errorf("時間不正確")
	}
	clock := t.Hour()*60 + t.Minute()
	q := r.quote(clock)
	if q == nil {
		// The day's own row is in by now: before the first trade it must not
		// be judged in place of the quote there was not.
		out.Conditions.Reason = "還沒有成交"
		if r.day.reason != "" {
			out.Conditions.Reason = r.day.reason
		}
		return out, nil
	}
	input, err := r.loader.Load(ctx, r.load, r.inst, q)
	if err != nil {
		return out, err
	}
	var values map[string]any
	var info map[string]ChipFieldInfo
	if len(r.operands) > 0 {
		values, info = r.intraday(at, clock)
	}
	result := LiveEvaluate(r.def, input, r.Date, values, info)
	out.Open, out.High, out.Low, out.Close, out.Volume = q.Open, q.High, q.Low, q.Close, q.TotalVolume
	out.ChangeRate = result["change_rate"]
	out.Status, _ = result["status"].(string)
	out.Conditions, _ = result["explanation"].(Explanation)
	return out, nil
}

// intraday are the rule's 盤中價 values as the scan at a time had them:
// 「最新」 is the scan's own time, a later time has not come yet.
func (r *LiveReplay) intraday(at string, clock int) (map[string]any, map[string]ChipFieldInfo) {
	values, info := map[string]any{}, map[string]ChipFieldInfo{}
	for _, o := range r.operands {
		m, _ := intradayMinute(o.At)
		if m > clock {
			info[operandKey(o)] = ChipFieldInfo{Status: "unknown", Reason: "尚未到 " + o.At}
			continue
		}
		then := o
		if m < 0 {
			then.At = at
		}
		v, i := intradayValues(r.day, r.previous, []Operand{then})
		for _, value := range v {
			values[operandKey(o)] = value
		}
		for _, value := range i {
			info[operandKey(o)] = value
		}
	}
	return values, info
}

// ReplayMinute is one minute of a replayed day, for its chart.
type ReplayMinute struct {
	Time   string  `json:"time"`
	Open   float64 `json:"open"`
	High   float64 `json:"high"`
	Low    float64 `json:"low"`
	Close  float64 `json:"close"`
	Volume float64 `json:"volume"`
}

// Minutes are the day's traded minutes and the price it is measured from.
func (r *LiveReplay) Minutes() ([]ReplayMinute, float64) {
	out := []ReplayMinute{}
	for _, b := range r.day.bars {
		if b.volume > 0 {
			out = append(out, ReplayMinute{fmt.Sprintf("%02d:%02d", b.minute/60, b.minute%60), b.open, b.high, b.low, b.close, b.volume})
		}
	}
	return out, r.day.reference
}
