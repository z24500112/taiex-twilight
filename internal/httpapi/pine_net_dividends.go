package httpapi

import (
	"context"
	"encoding/json"
	"maps"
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

// TradingView's Taiwan dividends.net is the gross cash amount restated for
// the share actions that follow it: the gross amount divided by the product of
// every split and stock dividend effective on or after the ex-date. Without a
// later share action the net series has no value. The archived 0050 and 2330
// series match this rule: 0050's payouts before its 2025-06-18 4:1 split are a
// quarter of gross and later payouts are na; 2330's 2004-2009 payouts are
// divided by the stock dividends of their own and later years.
func pineNetDividends(items []pineEventPoint, factors map[string]float64) {
	// By date: a product in the map's order differs in its last bit from one
	// answer to the next, and a script that adds the values up with it.
	dates := slices.Sorted(maps.Keys(factors))
	for i := range items {
		if items[i].Value == nil {
			continue
		}
		exDate := time.UnixMilli(items[i].Time).In(realtime.Taipei).Format(time.DateOnly)
		product := 1.0
		for _, date := range dates {
			if date >= exDate {
				product *= factors[date]
			}
		}
		if product == 1 {
			items[i].Value = nil
			continue
		}
		// The native series divides the rounded gross amount without rounding again.
		net := *items[i].Value / product
		items[i].Value = &net
	}
}
