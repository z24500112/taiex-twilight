package httpapi

import (
	"context"
	"encoding/json"
	"maps"
	"math"
	"slices"
	"time"

	"twstock/internal/realtime"
)

// pineShareFactors returns the share ratio of every split and stock dividend
// effective on or before end, keyed by its effective Taipei date.
func (s *Server) pineShareFactors(ctx context.Context, code, end, exchange, kind, registerStart string) (map[string]float64, error) {
	dates := []string{}
	if exchange == "TWSE" && kind == "etf" {
		dates = append(dates, twseETFSplits.dates[code]...)
	}
	registryDates, _ := json.Marshal(dates)
	parts := map[string]map[string]float64{}
	for _, field := range []string{"numerator", "denominator"} {
		rows, err := s.S.DB.Query(ctx, `SELECT x.event_date::text,x.value FROM (`+pineSplitRows+`) AS x(event_time,value,event_date)`,
			code, end, exchange, string(pineSplitJSON), field, pineSplitRequestDates, string(registryDates),
			string(pineShareActionJSON), string(pineVerifiedPayoutJSON), registerStart)
		if err != nil {
			return nil, err
		}
		values := map[string]float64{}
		for rows.Next() {
			var date string
			var value *float64
			if err = rows.Scan(&date, &value); err != nil {
				rows.Close()
				return nil, err
			}
			if value != nil && *value > 0 {
				values[date] = *value
			}
		}
		rows.Close()
		if err = rows.Err(); err != nil {
			return nil, err
		}
		parts[field] = values
	}
	factors := map[string]float64{}
	for date, numerator := range parts["numerator"] {
		if denominator := parts["denominator"][date]; denominator > 0 && numerator != denominator {
			factors[date] = numerator / denominator
		}
	}
	return factors, nil
}

// pineShareRegisterStart returns the first day that the issue's registers of
// equity actions and notices cover. Share ratios before it come from the
// provider's split, par-value and stock dividend records; from it on, only
// the registers apply. An issue without a register has no start.
func pineShareRegisterStart(symbol string) string {
	start := "9999-12-31"
	if _, known := pineEquityActionRegister.Symbols[symbol]; known || pinePayoutSplitSymbols[symbol] {
		start = pineEquityActionRegister.First
	}
	for _, n := range pineSplitNotices {
		if n.Symbol == symbol && n.Date < start {
			start = n.Date
		}
	}
	for _, n := range pineShareActions {
		if n.Symbol == symbol && n.Date < start {
			start = n.Date
		}
	}
	return start
}

// pineActionDays are the days of share actions in order: a product in the
// map's order differs in its last bit from one answer to the next, and a
// script that adds the values up with it.
func pineActionDays(ratios map[string]float64) []string { return slices.Sorted(maps.Keys(ratios)) }

// TradingView's Taiwan dividends.net is the gross cash amount restated for
// the share actions on and after its ex-date: stock dividends, rights issues,
// splits (and capital reductions, which the site's prices do not account for;
// see pine_share_restatement.go). Without one the net series has no value. The
// inverse of each ratio is rounded to six decimals, as the price feed's, and
// carried like the gross amounts, in single precision with nine digits; the
// payout is multiplied by their product without rounding again. That gives
// all ten decimals of every payout from 2018 of the issuers compared on
// 2026-12-27: 2.0999999 of 8926 on 2025-07-01 is 2.0382893365 after
// 0.970614016, 25.5 of 5904 on 2026-07-16 is 2.5500000255 after 0.100000001,
// and 0.400000006 of 2614 on 2026-10-06 is 0.3478080088, its own day's stock
// dividend and rights issue together. The archived 0050 and 2330 series match
// it too.
func pineNetDividends(items []pineEventPoint, ratios map[string]float64) {
	dates := pineActionDays(ratios)
	for i := range items {
		if items[i].Value == nil {
			continue
		}
		exDate := time.UnixMilli(items[i].Time).In(realtime.Taipei).Format(time.DateOnly)
		product, restated := 1.0, false
		for _, date := range dates {
			if date >= exDate {
				product *= pineCashDividend(math.Round(1e6/ratios[date]) / 1e6)
				restated = true
			}
		}
		if !restated {
			items[i].Value = nil
			continue
		}
		net := *items[i].Value * product
		items[i].Value = &net
	}
}
