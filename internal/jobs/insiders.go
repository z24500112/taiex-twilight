package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/provider"
)

// InsiderHoldingsDataset holds an issuer's monthly insider holdings from the
// exchanges' open data, one record per stock and month: the report's lines
// and the shares its insiders hold with their related parties, counting each
// person once. syminfo.shares_outstanding_float takes them out of the total.
const InsiderHoldingsDataset = "MOPSInsiderHoldings"

// syncInsiderHoldings reads each market's latest monthly report once a day
// outside the post-close window, as the paid capital import does. The open data
// keeps only the latest month, so each month is stored as it is published.
func (w *Worker) syncInsiderHoldings(ctx context.Context, now time.Time) error {
	official := provider.NewOfficialWithStore(w.S)
	var failures []error
	for _, market := range []string{"twse", "tpex"} {
		var claimed string
		err := w.S.DB.QueryRow(ctx, `INSERT INTO insider_imports(market,next_attempt) SELECT $1,now()+interval '30 minutes' WHERE NOT EXISTS(SELECT 1 FROM postclose_days WHERE finished_at IS NULL AND starts_at<=now())
          ON CONFLICT(market) DO UPDATE SET next_attempt=excluded.next_attempt
          WHERE insider_imports.next_attempt<=now() RETURNING market`, market).Scan(&claimed)
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return err
		}
		rows, err := official.InsiderHoldings(ctx, market)
		if err == nil {
			err = saveInsiderHoldings(ctx, w, market, now, rows)
		}
		if err != nil {
			_, saveErr := w.S.DB.Exec(ctx, `UPDATE insider_imports SET error=$2 WHERE market=$1`, market, err.Error())
			failures = append(failures, fmt.Errorf("%s: %w", market, errors.Join(err, saveErr)))
		}
	}
	return errors.Join(failures...)
}

type insiderLine struct {
	Title   string `json:"title"`
	Name    string `json:"name"`
	Shares  int64  `json:"shares"`
	Related int64  `json:"related"`
}

func saveInsiderHoldings(ctx context.Context, w *Worker, market string, now time.Time, rows []provider.InsiderHolding) error {
	bySymbol := map[string][]provider.InsiderHolding{}
	month := ""
	for _, row := range rows {
		if row.Published > now.Format(time.DateOnly) {
			return fmt.Errorf("內部人持股出表日期晚於今日")
		}
		bySymbol[row.Symbol] = append(bySymbol[row.Symbol], row)
		month = max(month, row.Month)
	}
	symbols := make([]string, 0, len(bySymbol))
	for symbol := range bySymbol {
		symbols = append(symbols, symbol)
	}
	slices.Sort(symbols)
	revision := time.Now().UnixMicro()
	return pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
		batch := &pgx.Batch{}
		for _, symbol := range symbols {
			report := bySymbol[symbol]
			lines := make([]insiderLine, len(report))
			for i, row := range report {
				lines[i] = insiderLine{row.Title, row.Name, row.Shares, row.Related}
			}
			payload, err := json.Marshal(map[string]any{"stock_id": symbol, "market": market, "month": report[0].Month[:7],
				"published_on": report[0].Published, "held": provider.InsiderHeld(report), "lines": lines,
				"source": provider.InsiderFeeds[market]})
			if err != nil {
				return err
			}
			batch.Queue(`INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES($1,$2,$3,'holdings',$4,$5)
				ON CONFLICT (dataset,symbol,date,record_key) DO UPDATE SET payload=EXCLUDED.payload,revision=EXCLUDED.revision,fetched_at=now()
				WHERE dataset_records.payload IS DISTINCT FROM EXCLUDED.payload`, InsiderHoldingsDataset, symbol, report[0].Month, payload, revision)
		}
		if err := tx.SendBatch(ctx, batch).Close(); err != nil {
			return err
		}
		next := time.Date(now.Year(), now.Month(), now.Day()+1, 6, 0, 0, 0, now.Location())
		_, err := tx.Exec(ctx, `UPDATE insider_imports SET data_month=$2,row_count=$3,error=NULL,next_attempt=$4 WHERE market=$1`, market, month, len(rows), next)
		return err
	})
}
