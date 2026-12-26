package pinescreen

import (
	"context"

	"twstock/internal/realtime"
	"twstock/internal/research"
)

// Screener computes the stocks of Pine Screener runs (research.PineScreener).
type Screener struct {
	Host *Host
	// Read answers the host's API reads as the run's owner.
	Read func(ctx context.Context, owner int64) (Reader, error)
}

// Screen calculates one stock. A stock the script fails on is "unknown",
// with the script's diagnostic, as TradingView lists such a symbol apart.
func (s Screener) Screen(ctx context.Context, owner int64, pine research.PineScreen, inst research.Instrument, date string) (string, map[string]any, error) {
	read, err := s.Read(ctx, owner)
	if err != nil {
		return "", nil, err
	}
	result, err := s.Host.Run(realtime.WithPages(ctx), Job{Source: pine.Source, Symbol: inst.Symbol, Timeframe: pine.Timeframe, Date: date,
		Bars: pine.Bars, Inputs: pine.Inputs}, read)
	if err != nil {
		return "", nil, err
	}
	payload := map[string]any{"symbol": inst.Symbol, "name": inst.Name, "market": inst.Market, "ms": result.MS}
	if result.Error != "" {
		payload["error"] = result.Error
		return "unknown", payload, nil
	}
	payload["ticker"], payload["time"], payload["bars"] = result.Ticker, result.Time, result.Bars
	payload["plots"], payload["alerts"] = result.Plots, result.Alerts
	payload["bar"], payload["previous_bar"] = result.Bar, result.PreviousBar
	if len(result.Format) > 0 {
		payload["format"] = result.Format
	}
	payload["runtime"] = s.Host.Runtime()
	return "matched", payload, nil
}
