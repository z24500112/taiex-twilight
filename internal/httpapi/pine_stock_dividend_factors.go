package httpapi

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// TradingView's chart feed treats a Taiwan stock dividend as a split: the
// bars before the ex-rights day are divided by the share ratio, and volume
// multiplied by it. The Pine Screener scan of 2026-12-07
// (testdata/pine-tv-taiwan-v6-screener-prices-20261207) shows it for eleven
// TW50 stocks, for example Yuanta's 0.4 TWD of 2026-08-18 as 1040/1000 and
// its 0.3 TWD of 2025-08-12 as 1030/1000. The ratio is the request.splits()
// one (pineSplitRows): s TWD per NT$10 share is floor(100·s) new shares per
// thousand.
//
// Stocks with registered share actions keep them; this covers the others in
// the default basis from the stock dividend policy (TaiwanStockDividend).

// pineStockDividendHistory is true when a stock has a stock dividend whose
// ex-rights day is on or before the analysis date ($2), so the chart asks for
// the default adjustment.
const pineStockDividendHistory = `EXISTS(SELECT 1 FROM dataset_records WHERE symbol=$1 AND dataset='TaiwanStockDividend'
	AND payload->>'StockExDividendTradingDate' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
	AND (payload->>'StockExDividendTradingDate')::date<=NULLIF($2,'')::date
	AND floor((COALESCE((payload->>'StockEarningsDistribution')::numeric,0)
		+COALESCE((payload->>'StockStatutorySurplus')::numeric,0))*100)>0)`

// pineStockDividendRows lists each ex-rights day after $2 and through $3 with
// its new shares per thousand, from the latest announcement visible by $3.
const pineStockDividendRows = `SELECT date::text,free FROM (
	SELECT DISTINCT ON (payload->>'StockExDividendTradingDate')
		(payload->>'StockExDividendTradingDate')::date AS date,
		floor((COALESCE((payload->>'StockEarningsDistribution')::numeric,0)
			+COALESCE((payload->>'StockStatutorySurplus')::numeric,0))*100)::bigint AS free
	FROM dataset_records WHERE symbol=$1 AND dataset='TaiwanStockDividend'
		AND payload->>'StockExDividendTradingDate' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
		AND (payload->>'StockExDividendTradingDate')::date>$2::date
		AND (payload->>'StockExDividendTradingDate')::date<=$3::date
		AND COALESCE(NULLIF(payload->>'AnnouncementDate',''),payload->>'StockExDividendTradingDate')<=to_char($3::date,'YYYY-MM-DD')
	ORDER BY payload->>'StockExDividendTradingDate',payload->>'AnnouncementDate' DESC,
		payload->>'AnnouncementTime' DESC NULLS LAST,revision DESC
) latest WHERE free>0 ORDER BY date`

// addStockDividendFactors adds the stock dividends of the default basis that
// no registered action already covers on the same day. The price factor is
// the one of the verified free-share distributions (pineShareAction).
func addStockDividendFactors(ctx context.Context, tx pgx.Tx, code, from, end string, cutoff int64, factors map[string]pineFactor) error {
	rows, err := tx.Query(ctx, pineStockDividendRows, code, from, end)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var day string
		var free int64
		if err = rows.Scan(&day, &free); err != nil {
			return err
		}
		if _, exists := factors[day]; exists || !pineActionInWindow(day, from, end, cutoff) {
			continue
		}
		price := pineShareAction{BaseShares: 1000, FreeShares: float64(free)}.priceFactor()
		factors[day] = pineFactor{Date: day, Price: price, Volume: 1 / price}
	}
	return rows.Err()
}
