package jobs

import (
	"context"
	"errors"
	"fmt"
	"time"

	"twstock/internal/provider"
	"twstock/internal/store"

	"github.com/jackc/pgx/v5"
)

// issuerPortfolio reads an issuer's portfolio of an ETF announced on day;
// tests replace it.
var issuerPortfolio = func(ctx context.Context, o *provider.Official, issuer, ticker string, day time.Time) (*provider.ETFPortfolio, error) {
	switch issuer {
	case "yuanta":
		body, err := o.YuantaPortfolio(ctx, ticker, day)
		if err != nil {
			return nil, err
		}
		return provider.ParseYuantaPortfolio(body, ticker)
	}
	return nil, fmt.Errorf("未知的投信 %s", issuer)
}

// etfIssuers names each issuer's ETFs by the prefix of their names.
var etfIssuers = map[string]string{"yuanta": "元大%"}

// syncETFIssuerHoldings reads the issuers' ETF portfolios at each quarter's
// end since 2021 Q4, up to ten a call, newest quarter first. The portfolio
// announced on the trading day after a quarter's end holds its last close.
// An ETF without domestic stocks is skipped for good; a quarter before an
// ETF's portfolio existed is recorded as having none.
func (w *Worker) syncETFIssuerHoldings(ctx context.Context, now time.Time) error {
	for issuer, prefix := range etfIssuers {
		if _, err := w.S.DB.Exec(ctx, `INSERT INTO etf_issuer_imports(issuer,ticker,quarter_end)
 SELECT $1,i.symbol,q.quarter_end FROM instruments i CROSS JOIN etf_quarter_imports q
 WHERE i.kind='etf' AND i.name LIKE $2 AND i.delisted_on IS NULL AND q.quarter_end>=$3::date
 AND EXISTS(SELECT 1 FROM calendar c WHERE c.is_open AND c.market='all' AND c.date>q.quarter_end AND c.date<$4::date)
 ON CONFLICT DO NOTHING`, issuer, prefix, etfQuarterEarliest, now.Format(time.DateOnly)); err != nil {
			return err
		}
	}
	official := provider.NewOfficialWithStore(w.S)
	for range 10 {
		var issuer, ticker string
		var quarter, last, announced time.Time
		err := w.S.DB.QueryRow(ctx, `UPDATE etf_issuer_imports SET next_attempt=now()+interval '30 minutes' WHERE (issuer,ticker,quarter_end)=(
  SELECT issuer,ticker,quarter_end FROM etf_issuer_imports WHERE imported_at IS NULL AND next_attempt<=now()
  AND NOT EXISTS(SELECT 1 FROM postclose_days WHERE finished_at IS NULL AND starts_at<=now())
  ORDER BY quarter_end DESC,issuer,ticker LIMIT 1)
 RETURNING issuer,ticker,quarter_end,
  (SELECT max(date) FROM calendar WHERE is_open AND market='all' AND date<=quarter_end),
  (SELECT min(date) FROM calendar WHERE is_open AND market='all' AND date>quarter_end)`).Scan(&issuer, &ticker, &quarter, &last, &announced)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		p, err := issuerPortfolio(ctx, official, issuer, ticker, announced)
		if err != nil {
			var cooldown *store.SourceCooldownError
			if errors.As(err, &cooldown) {
				_, saveErr := w.S.DB.Exec(ctx, `UPDATE etf_issuer_imports SET next_attempt=now()+$4::interval WHERE issuer=$1 AND ticker=$2 AND quarter_end=$3`,
					issuer, ticker, quarter, fmt.Sprintf("%d seconds", int(cooldown.RetryAfter.Seconds())+1))
				return errors.Join(err, saveErr)
			}
			_, saveErr := w.S.DB.Exec(ctx, `UPDATE etf_issuer_imports SET error=$4,next_attempt=now()+interval '1 day' WHERE issuer=$1 AND ticker=$2 AND quarter_end=$3`, issuer, ticker, quarter, err.Error())
			return fmt.Errorf("%s %s %s: %w", issuer, ticker, quarter.Format("2006-01"), errors.Join(err, saveErr))
		}
		switch {
		case p == nil || p.TradeDate != last.Format(time.DateOnly):
			_, err = w.S.DB.Exec(ctx, `UPDATE etf_issuer_imports SET imported_at=now(),row_count=0,error='這一季底沒有投資組合' WHERE issuer=$1 AND ticker=$2 AND quarter_end=$3`, issuer, ticker, quarter)
		case len(p.Shares) == 0:
			_, err = w.S.DB.Exec(ctx, `UPDATE etf_issuer_imports SET imported_at=now(),row_count=0,error='不含國內股票' WHERE issuer=$1 AND ticker=$2`, issuer, ticker)
		default:
			err = saveETFPortfolio(ctx, w.S, quarter, p)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func saveETFPortfolio(ctx context.Context, s *store.Store, quarter time.Time, p *provider.ETFPortfolio) error {
	revision, err := s.Revision(ctx)
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM etf_issuer_holdings WHERE trade_date=$1 AND issuer=$2 AND ticker=$3`, p.TradeDate, p.Issuer, p.Ticker); err != nil {
			return err
		}
		batch := &pgx.Batch{}
		for symbol, shares := range p.Shares {
			batch.Queue(`INSERT INTO etf_issuer_holdings(trade_date,issuer,ticker,fund,symbol,shares,nav,revision) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
				p.TradeDate, p.Issuer, p.Ticker, p.Fund, symbol, shares, p.NAV, revision)
		}
		if err := tx.SendBatch(ctx, batch).Close(); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE etf_issuer_imports SET imported_at=now(),row_count=$4,error=NULL WHERE issuer=$1 AND ticker=$2 AND quarter_end=$3`, p.Issuer, p.Ticker, quarter, len(p.Shares))
		return err
	})
}
