package store

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/jackc/pgx/v5"
)

type TickSlice struct{ Contract, TradingDay, Session string }
type MinuteTicks map[TickSlice]map[string]int64

// Replace one complete source response atomically, including withdrawn slices.
func SaveMinuteTicks(ctx context.Context, tx pgx.Tx, symbol, physical string, ticks MinuteTicks) error {
	if len(ticks) == 0 {
		return fmt.Errorf("逐筆資料沒有可核對的成交")
	}
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('minute-ticks:'||$1||':'||$2,0))`, symbol, physical); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM finmind_minute_ticks WHERE symbol=$1 AND physical_date=$2`, symbol, physical); err != nil {
		return err
	}
	batch := &pgx.Batch{}
	for slice, minutes := range ticks {
		data, err := json.Marshal(minutes)
		if err != nil {
			return err
		}
		batch.Queue(`INSERT INTO finmind_minute_ticks(symbol,physical_date,contract,trading_date,session,volumes) VALUES($1,$2,$3,$4,$5,$6)`, symbol, physical, slice.Contract, slice.TradingDay, slice.Session, data)
	}
	return tx.SendBatch(ctx, batch).Close()
}
