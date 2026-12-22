package jobs

import (
	"context"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5"
	"time"
	"twstock/internal/provider"
)

func (w *Worker) syncCapital(ctx context.Context, now time.Time) error {
	official := provider.NewOfficialWithStore(w.S)
	var failures []error
	for _, market := range []string{"twse", "tpex", "emerging"} {
		var claimed string
		err := w.S.DB.QueryRow(ctx, `INSERT INTO capital_imports(market,next_attempt) SELECT $1,now()+interval '30 minutes' WHERE NOT EXISTS(SELECT 1 FROM postclose_days WHERE finished_at IS NULL AND starts_at<=now())
          ON CONFLICT(market) DO UPDATE SET next_attempt=excluded.next_attempt
          WHERE capital_imports.next_attempt<=now() RETURNING market`, market).Scan(&claimed)
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return err
		}
		register, err := official.CompanyRegister(ctx, market)
		if err == nil {
			err = w.saveCapital(ctx, market, now, register.Capital)
		}
		if err == nil {
			err = saveProfiles(ctx, w.S, register.Profiles)
		}
		if err != nil {
			_, saveErr := w.S.DB.Exec(ctx, `UPDATE capital_imports SET error=$2 WHERE market=$1`, market, err.Error())
			failures = append(failures, fmt.Errorf("%s: %w", market, errors.Join(err, saveErr)))
		}
	}
	return errors.Join(failures...)
}

func (w *Worker) saveCapital(ctx context.Context, market string, now time.Time, rows []provider.CapitalRow) error {
	return pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
		batch := &pgx.Batch{}
		newest := ""
		for _, row := range rows {
			if row.Date > now.Format("2006-01-02") {
				return fmt.Errorf("股本出表日期晚於今日")
			}
			if row.Date > newest {
				newest = row.Date
			}
			batch.Queue(`INSERT INTO company_capital(symbol,data_date,market,amount) VALUES($1,$2,$3,$4)
                ON CONFLICT(symbol,data_date,market) DO UPDATE SET amount=excluded.amount WHERE company_capital.amount<>excluded.amount`, row.Symbol, row.Date, market, row.Amount)
		}
		if err := tx.SendBatch(ctx, batch).Close(); err != nil {
			return err
		}
		next := time.Date(now.Year(), now.Month(), now.Day()+1, 6, 0, 0, 0, now.Location())
		if newest < now.Format("2006-01-02") && now.Add(4*time.Hour).Before(next) {
			next = now.Add(4 * time.Hour)
		}
		_, err := tx.Exec(ctx, `UPDATE capital_imports SET data_date=$2,row_count=$3,error=NULL,next_attempt=$4 WHERE market=$1`, market, newest, len(rows), next)
		return err
	})
}
