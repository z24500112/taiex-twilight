package jobs

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"github.com/jackc/pgx/v5"
	"sort"
)

// Every original price-level row survives in a lossless archive. Compact daily
// branch totals serve both exact-share and whole-lot interval ranking.
func (w *Worker) saveBranchArchive(ctx context.Context, symbol, date string, rows []map[string]any) error {
	if len(rows) == 0 {
		return nil
	} // An empty response is not a complete zero day.
	totals, err := branchTotals(symbol, date, rows)
	if err != nil {
		return err
	}
	raw, err := json.Marshal(rows)
	if err != nil {
		return err
	}
	hash := sha256.Sum256(raw)
	var zipped bytes.Buffer
	zw := gzip.NewWriter(&zipped)
	if _, err = zw.Write(raw); err != nil {
		return err
	}
	if err = zw.Close(); err != nil {
		return err
	}
	ids := make([]string, 0, len(totals))
	for id := range totals {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	compact := make([][]any, 0, len(ids))
	for _, id := range ids {
		v := totals[id]
		compact = append(compact, []any{id, v.name, v.buy, v.sell, v.rows})
	}
	tx, err := w.S.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(7712348,hashtext($1))`, symbol+":"+date); err != nil {
		return err
	}
	var rev int64
	// Re-fetching identical data does not create another archive revision.
	err = tx.QueryRow(ctx, `SELECT a.revision FROM broker_branch_archives a JOIN broker_branch_days d USING(symbol,date,revision) WHERE symbol=$1 AND date=$2 AND sha256=$3`, symbol, date, hex.EncodeToString(hash[:])).Scan(&rev)
	if err != nil && err != pgx.ErrNoRows {
		return err
	}
	if rev == 0 {
		if err = tx.QueryRow(ctx, `SELECT nextval('data_revision_seq')`).Scan(&rev); err != nil {
			return err
		}
		// Existing branch revisions use UnixMicro. Keep the same ordered domain so
		// cached histories and provenance cannot overlook a newly archived revision.
		if err = tx.QueryRow(ctx, `SELECT greatest($1::bigint,(extract(epoch from clock_timestamp())*1000000)::bigint)`, rev).Scan(&rev); err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `INSERT INTO broker_branch_archives(symbol,date,revision,payload_gzip,sha256,totals,row_count) VALUES($1,$2,$3,$4,$5,$6,$7)`, symbol, date, rev, zipped.Bytes(), hex.EncodeToString(hash[:]), marshal(compact), len(rows)); err != nil {
			return err
		}
	}
	if _, err = tx.Exec(ctx, `INSERT INTO broker_branch_days(symbol,date,row_count,revision) VALUES($1,$2,$3,$4) ON CONFLICT(symbol,date) DO UPDATE SET row_count=excluded.row_count,revision=excluded.revision,fetched_at=now()`, symbol, date, len(rows), rev); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
