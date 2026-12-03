package jobs

import (
	"context"
	"fmt"
	"github.com/jackc/pgx/v5"
	"math"
	"strconv"
	"twstock/internal/provider"
)

// Called inside the raw-record replacement transaction. Reject the entire day
// on malformed rows; a partial response can never become a complete ranking.
type branch struct {
	name      string
	buy, sell float64
	rows      int
}

func branchTotals(symbol, date string, rows []map[string]any) (map[string]branch, error) {
	totals := map[string]branch{}
	for _, r := range rows {
		id := provider.S(r, "securities_trader_id")
		b, e1 := strconv.ParseFloat(fmt.Sprint(r["buy"]), 64)
		s, e2 := strconv.ParseFloat(fmt.Sprint(r["sell"]), 64)
		if id == "" || provider.S(r, "stock_id") != symbol || provider.S(r, "date") != date || e1 != nil || e2 != nil || math.IsNaN(b) || math.IsNaN(s) || math.IsInf(b, 0) || math.IsInf(s, 0) || b < 0 || s < 0 {
			return nil, fmt.Errorf("分點明細不完整或欄位異常，保留原資料")
		}
		v := totals[id]
		v.name = provider.S(r, "securities_trader")
		v.buy += b
		v.sell += s
		v.rows++
		totals[id] = v
	}
	if len(rows) == 0 {
		return nil, fmt.Errorf("尚未取得完整分點日資料")
	}
	return totals, nil
}

func saveBranchDay(ctx context.Context, tx pgx.Tx, symbol, date string, rows []map[string]any, rev int64) error {
	totals, err := branchTotals(symbol, date, rows)
	if err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO broker_branch_days(symbol,date,row_count,revision) VALUES($1,$2,$3,$4) ON CONFLICT(symbol,date) DO UPDATE SET row_count=excluded.row_count,revision=excluded.revision,fetched_at=now()`, symbol, date, len(rows), rev); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM broker_branch_daily WHERE symbol=$1 AND date=$2`, symbol, date); err != nil {
		return err
	}
	batch := &pgx.Batch{}
	for id, v := range totals {
		batch.Queue(`INSERT INTO broker_branch_daily(symbol,date,branch_id,name,buy,sell,revision) VALUES($1,$2,$3,$4,$5,$6,$7)`, symbol, date, id, v.name, v.buy, v.sell, rev)
	}
	return tx.SendBatch(ctx, batch).Close()
}
