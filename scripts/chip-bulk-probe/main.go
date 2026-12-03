// Read-only capability probe. Never prints tokens or signed download URLs.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/jackc/pgx/v5/pgxpool"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"time"
	"twstock/internal/provider"
	"twstock/internal/security"
	"twstock/internal/store"
)

func main() {
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	db, err := pgxpool.New(ctx, os.Getenv("DATABASE_URL"))
	check(err)
	defer db.Close()
	vault, err := security.OpenVault(filepath.Join(os.Getenv("DATA_DIR"), "master.key"))
	check(err)
	var enc string
	check(db.QueryRow(ctx, "SELECT encrypted_token FROM providers WHERE id='finmind'").Scan(&enc))
	token, err := vault.Decrypt(enc)
	check(err)
	check(provider.WaitBudget(ctx, &store.Store{DB: db}, false))
	req, err := http.NewRequestWithContext(ctx, "GET", "https://api.finmindtrade.com/api/v4/storage_objects?dataset=TaiwanStockTradingDailyReportSecIdAgg&date=2026-11-13", nil)
	check(err)
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := (&http.Client{Timeout: 80 * time.Second}).Do(req)
	if err != nil {
		panic("bulk endpoint connection failed")
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, 8<<20))
	check(err)
	out := map[string]any{"status": res.StatusCode, "content_type": res.Header.Get("Content-Type"), "bytes_read": len(b), "parquet": len(b) >= 4 && string(b[:4]) == "PAR1"}
	if !out["parquet"].(bool) {
		var body map[string]any
		if json.Unmarshal(b, &body) == nil {
			for _, k := range []string{"msg", "detail", "status"} {
				if v, ok := body[k]; ok {
					out[k] = v
				}
			}
		}
	}
	check(json.NewEncoder(os.Stdout).Encode(out))
}
func check(err error) {
	if err != nil {
		panic(fmt.Sprintf("probe failed: %T", err))
	}
}
