package store

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"github.com/jackc/pgx/v5"
	"io"
)

// BranchRaw returns the full source response for the current validated revision.
func (s *Store) BranchRaw(ctx context.Context, symbol, date string) ([]map[string]any, error) {
	var zipped []byte
	var digest string
	err := s.DB.QueryRow(ctx, `SELECT a.payload_gzip,a.sha256 FROM broker_branch_archives a JOIN broker_branch_days d USING(symbol,date,revision) WHERE a.symbol=$1 AND a.date=$2`, symbol, date).Scan(&zipped, &digest)
	var raw []byte
	if err == pgx.ErrNoRows {
		err = s.DB.QueryRow(ctx, `SELECT payload FROM raw_data WHERE source='finmind' AND dataset='TaiwanStockTradingDailyReport' AND symbol=$1 AND date=$2 AND (EXISTS(SELECT 1 FROM broker_branch_days WHERE symbol=$1 AND date=$2) OR NOT EXISTS(SELECT 1 FROM broker_branch_supplements WHERE symbol=$1 AND date=$2))`, symbol, date).Scan(&raw)
	} else if err == nil {
		var zr *gzip.Reader
		zr, err = gzip.NewReader(bytes.NewReader(zipped))
		if err == nil {
			raw, err = io.ReadAll(zr)
			zr.Close()
		}
		if err == nil {
			h := sha256.Sum256(raw)
			if hex.EncodeToString(h[:]) != digest {
				err = fmt.Errorf("分點原始封存校驗失敗")
			}
		}
	}
	if err == pgx.ErrNoRows {
		err = s.DB.QueryRow(ctx, `SELECT levels FROM broker_branch_supplements s WHERE symbol=$1 AND date=$2 AND NOT EXISTS(SELECT 1 FROM broker_branch_days d WHERE d.symbol=s.symbol AND d.date=s.date)`, symbol, date).Scan(&raw)
	}
	if err != nil {
		return nil, err
	}
	var rows []map[string]any
	if err = json.Unmarshal(raw, &rows); err != nil {
		return nil, err
	}
	return rows, nil
}
