package main

import (
	"encoding/csv"
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"time"
	"twstock/internal/realtime"
)

func readRows(dir, name string) [][]string {
	f, err := os.Open(filepath.Join(dir, name))
	if err != nil {
		log.Fatal(err)
	}
	defer f.Close()
	rows, err := csv.NewReader(f).ReadAll()
	if err != nil {
		log.Fatal(err)
	}
	if len(rows) < 2 {
		log.Fatalf("missing observations in %s", name)
	}
	return rows[1:]
}

func number(s string) float64 {
	n, err := strconv.ParseFloat(s, 64)
	if err != nil {
		log.Fatal(err)
	}
	return n
}

func main() {
	if len(os.Args) != 2 {
		log.Fatal("usage: go run ./scripts/pine-taiwan-replay <site-input-directory>")
	}
	dir := os.Args[1]
	rows := map[string][]realtime.Bar{}
	for _, r := range readRows(dir, "minutes.csv") {
		stamp, err := time.Parse("2006-01-02 15:04:05Z07", r[2])
		if err != nil {
			log.Fatal(err)
		}
		var volume *int64
		if r[8] != "" {
			value, err := strconv.ParseInt(r[8], 10, 64)
			if err != nil {
				log.Fatal(err)
			}
			volume = &value
		}
		rows[r[0]] = append(rows[r[0]], realtime.Bar{Date: r[1], Start: stamp, End: stamp.Add(time.Minute),
			Session: r[3], Open: number(r[4]), High: number(r[5]), Low: number(r[6]),
			Close: number(r[7]), Volume: volume, Source: "official"})
	}
	var openDays []string
	for _, day := range readRows(dir, "calendar.csv") {
		if day[1] == "t" {
			openDays = append(openDays, day[0])
		}
	}
	out := map[string]map[int][]realtime.Bar{}
	for symbol, bars := range rows {
		venue := map[string]string{"2330": "twse", "6488": "tpex"}[symbol]
		for _, continuous := range []bool{false, true} {
			label := symbol
			if !continuous {
				label += ":baseline"
			}
			out[label] = map[int][]realtime.Bar{}
			for _, n := range []int{1, 5, 10, 15, 30, 60} {
				now := time.Date(2026, 11, 23, 16, 0, 0, 0, realtime.Taipei)
				if continuous {
					out[label][n] = realtime.AggregateContinuousMarket(slices.Clone(bars), n, now, func(string) string { return venue }, openDays)
				} else {
					aggregated := realtime.AggregateMarket(slices.Clone(bars), n, now, venue)
					realtime.MarkHistoryGaps(aggregated, openDays, venue)
					out[label][n] = aggregated
				}
			}
		}
	}
	f, err := os.Create(filepath.Join(dir, "minute-candles.json"))
	if err != nil {
		log.Fatal(err)
	}
	defer f.Close()
	if err := json.NewEncoder(f).Encode(out); err != nil {
		log.Fatal(err)
	}
}
