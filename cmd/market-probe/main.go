package main

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/jackc/pgx/v5/pgxpool"
	"os"
	"path/filepath"
	"time"
	"twstock/internal/marketdata"
	"twstock/internal/provider"
	"twstock/internal/security"
	"twstock/internal/store"
)

// Read-only operator diagnostics. Never outputs configuration, token, or session data.
func main() {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	db, e := pgxpool.New(ctx, os.Getenv("DATABASE_URL"))
	if e != nil {
		panic("database unavailable")
	}
	defer db.Close()
	s := &store.Store{DB: db}
	encout := json.NewEncoder(os.Stdout)
	if len(os.Args) > 1 && (os.Args[1] == "historical" || os.Args[1] == "calendar") {
		var enc string
		if e = db.QueryRow(ctx, "SELECT encrypted_token FROM providers WHERE id='finmind'").Scan(&enc); e != nil {
			panic("source unavailable")
		}
		v, e := security.OpenVault(filepath.Join(os.Getenv("DATA_DIR"), "master.key"))
		if e != nil {
			panic("vault unavailable")
		}
		token, e := v.Decrypt(enc)
		if e != nil {
			panic("source credential unavailable")
		}
		c := provider.New(token)
		c.Before = func(ctx context.Context) error { return provider.WaitBudget(ctx, s, false) }
		if os.Args[1] == "calendar" {
			rows, e := c.Fetch(ctx, "TaiwanStockTradingDate", "", "2026-10-20", "2026-11-12")
			encout.Encode(map[string]any{"rows": rows, "error": fmt.Sprint(e)})
			return
		}
		for _, p := range []string{"TAIEX", "TPEx", "TX"} {
			ds := "TaiwanStockPrice"
			if p == "TX" {
				ds = "TaiwanFuturesDaily"
			}
			rows, e := c.Fetch(ctx, ds, p, "2021-11-12", "2021-11-12")
			if e != nil {
				fmt.Println(p, e)
				continue
			}
			samples := []map[string]any{}
			for _, r := range rows {
				if p != "TX" || provider.S(r, "contract_date") == "202111" {
					samples = append(samples, r)
				}
			}
			encout.Encode(map[string]any{"product": p, "rows": len(rows), "samples": samples})
		}
		return
	}
	repo := marketdata.Repository{S: s}
	for _, id := range []string{"IDX:TAIEX", "IDX:TPEX", "FUT:TX:NEAR"} {
		for _, res := range []string{"day", "60"} {
			h, e := repo.History(ctx, id, res, "2026-11-11", "all")
			if e != nil {
				fmt.Println(id, e)
				continue
			}
			var first, last any
			if len(h.Items) > 0 {
				first = h.Items[0]
				last = h.Items[len(h.Items)-1]
			}
			encout.Encode(map[string]any{"id": id, "interval": res, "first": first, "last": last, "bars": len(h.Items), "gaps": h.Gaps})
		}
		q, e := repo.Quotes(ctx, id)
		if e != nil {
			fmt.Println(id, e)
		} else {
			encout.Encode(map[string]any{"id": id, "quote": q})
		}
	}
}
