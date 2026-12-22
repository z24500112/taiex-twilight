package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/provider"
	"twstock/internal/store"
)

// saveProfiles keeps the day's 公司基本資料 list. A company that moved to
// another market is on both lists for a while: the later list wins, and of
// one day's the exchange before the emerging board.
func saveProfiles(ctx context.Context, s *store.Store, rows []provider.CompanyProfile) error {
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		batch := &pgx.Batch{}
		for _, row := range rows {
			details, err := json.Marshal(row.Details)
			if err != nil {
				return err
			}
			batch.Queue(`INSERT INTO company_profiles AS p(symbol,market,data_date,name,founded_on,listed_on,par_value,issued_shares,details)
 VALUES($1,$2,$3,$4,NULLIF($5,'')::date,NULLIF($6,'')::date,$7,NULLIF($8::bigint,0),$9)
 ON CONFLICT(symbol) DO UPDATE SET market=excluded.market,data_date=excluded.data_date,name=excluded.name,founded_on=excluded.founded_on,
  listed_on=excluded.listed_on,par_value=excluded.par_value,issued_shares=excluded.issued_shares,details=excluded.details
 WHERE excluded.data_date>p.data_date OR excluded.data_date=p.data_date AND (excluded.market=p.market OR p.market='emerging')`,
				row.Symbol, row.Market, row.Date, row.Name, row.FoundedOn, row.ListedOn, row.ParValue, row.IssuedShares, details)
		}
		return tx.SendBatch(ctx, batch).Close()
	})
}

// companyPage reads a company's MOPS page; tests replace it.
var companyPage = func(ctx context.Context, o *provider.Official, symbol string) ([]byte, error) {
	return o.CompanyPage(ctx, symbol)
}

// syncCompanyBusiness reads what one company does (主要經營業務) from MOPS,
// the watchlists' companies first and each again after 30 days. It runs once
// a minute outside the post-close window, as it shares the exchange's
// request budget with the daily official data.
func (w *Worker) syncCompanyBusiness(ctx context.Context) error {
	var symbol string
	err := w.S.DB.QueryRow(ctx, `UPDATE company_profiles SET business_next=now()+interval '6 hours' WHERE symbol=(
  SELECT p.symbol FROM company_profiles p WHERE p.business_next<=now()
   AND NOT EXISTS(SELECT 1 FROM postclose_days WHERE finished_at IS NULL AND starts_at<=now())
  ORDER BY p.business_at IS NOT NULL, EXISTS(SELECT 1 FROM watchlists l WHERE l.symbol=p.symbol) DESC, p.market='emerging', p.symbol LIMIT 1)
 RETURNING symbol`).Scan(&symbol)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	page, err := companyPage(ctx, provider.NewOfficialWithStore(w.S), symbol)
	text := ""
	if err == nil {
		text, err = provider.ParseCompanyBusiness(page)
	}
	var cooldown *store.SourceCooldownError
	switch {
	case err == nil:
		_, err = w.S.DB.Exec(ctx, `UPDATE company_profiles SET business=$2,business_at=now(),business_next=now()+interval '30 days',business_error='' WHERE symbol=$1`, symbol, text)
		return err
	case errors.As(err, &cooldown):
		_, saveErr := w.S.DB.Exec(ctx, `UPDATE company_profiles SET business_next=now()+$2::interval WHERE symbol=$1`, symbol, fmt.Sprintf("%d seconds", int(cooldown.RetryAfter/time.Second)+1))
		return errors.Join(err, saveErr)
	case errors.Is(err, provider.ErrNoCompanyPage):
		_, err = w.S.DB.Exec(ctx, `UPDATE company_profiles SET business_next=now()+interval '30 days',business_error=$2 WHERE symbol=$1`, symbol, err.Error())
		return err
	default:
		_, saveErr := w.S.DB.Exec(ctx, `UPDATE company_profiles SET business_error=left($2,200) WHERE symbol=$1`, symbol, err.Error())
		return fmt.Errorf("%s: %w", symbol, errors.Join(err, saveErr))
	}
}
