// Explicit operator command: queue all instruments' chip gaps, with 29 warm-up sessions.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"os"
	"time"
	"twstock/internal/jobs"
	"twstock/internal/store"
)

func main() {
	start := flag.String("start", "", "first backtest date (inclusive)")
	end := flag.String("end", "", "last historical date (inclusive)")
	enable := flag.Bool("daily", false, "also enable market-wide daily maintenance")
	flag.Parse()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	s, e := store.Open(ctx, os.Getenv("DATABASE_URL"))
	check(e)
	defer s.DB.Close()
	var warm string
	check(s.DB.QueryRow(ctx, `SELECT COALESCE(min(date)::text,$1::date::text) FROM (SELECT DISTINCT date FROM calendar WHERE is_open AND date<$1::date ORDER BY date DESC LIMIT 29)d`, *start).Scan(&warm))
	ids, e := jobs.QueueChipHistory(ctx, s, warm, *end)
	check(e)
	if *enable {
		_, e = s.DB.Exec(ctx, `INSERT INTO settings(key,value) VALUES('chip-history-enabled','true') ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`)
		check(e)
	}
	check(json.NewEncoder(os.Stdout).Encode(map[string]any{"backtest_start": *start, "warmup_start": warm, "end": *end, "job_ids": ids, "daily": *enable, "status": "queued_not_yet_complete"}))
}
func check(e error) {
	if e != nil {
		panic(e)
	}
}
