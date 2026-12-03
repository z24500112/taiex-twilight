package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"time"

	"twstock/internal/realtime"
)

type minute struct {
	Symbol string    `json:"symbol"`
	Minute time.Time `json:"minute"`
	realtime.Bar
}

type observation struct {
	ObservedAt int64             `json:"observed_at"`
	Minutes    []minute          `json:"minutes"`
	Official   []json.RawMessage `json:"official"`
}

type exported struct {
	ObservedAt int64                     `json:"observed_at"`
	Datasets   map[string][]realtime.Bar `json:"datasets"`
}

func encode(encoder *json.Encoder, rows []minute, at int64, source string, date string) error {
	market := func(string) string { return "twse" }
	symbols := map[string][]realtime.Bar{"2330": {}, "2317": {}}
	for _, row := range rows {
		if _, ok := symbols[row.Symbol]; !ok || row.Session != "regular" || row.Date != date || row.Minute.IsZero() {
			return fmt.Errorf("unexpected minute in %s/%s/%s", row.Symbol, row.Date, row.Session)
		}
		row.Start = row.Minute
		row.Source = source
		symbols[row.Symbol] = append(symbols[row.Symbol], row.Bar)
	}
	out := exported{ObservedAt: at, Datasets: map[string][]realtime.Bar{}}
	for symbol, bars := range symbols {
		for _, frame := range []int{1, 5} {
			key := fmt.Sprintf("%s/%d", symbol, frame)
			out.Datasets[key] = realtime.AggregateContinuousMarket(
				bars, frame, time.UnixMilli(at), market, []string{date},
			)
		}
	}
	return encoder.Encode(out)
}

func run(input io.Reader, output io.Writer) error {
	decoder := json.NewDecoder(input)
	encoder := json.NewEncoder(output)
	var history []minute
	if err := decoder.Decode(&history); err != nil {
		return err
	}
	if err := encode(encoder, history, 0, "official", "2026-11-25"); err != nil {
		return err
	}

	var last int64
	for {
		var sample observation
		if err := decoder.Decode(&sample); err != nil {
			if err == io.EOF {
				return nil
			}
			return err
		}
		if sample.ObservedAt <= last || len(sample.Official) > 0 {
			return fmt.Errorf("invalid clock or superseded sampled data at %d", sample.ObservedAt)
		}
		last = sample.ObservedAt
		if err := encode(encoder, sample.Minutes, sample.ObservedAt, "sampled", "2026-11-26"); err != nil {
			return err
		}
	}
}

func main() {
	if err := run(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
