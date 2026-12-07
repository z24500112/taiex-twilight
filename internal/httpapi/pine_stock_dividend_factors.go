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
// A cash capital increase with subscription by the shareholders is adjusted
// too, by the theoretical ex-rights ratio of the registered rights issues
// (pineShareAction): the last close before the ex-rights day, the
// subscription price and the subscription rate, which the dividend policy
// gives in shares per hundred. The scan of the same day
// (testdata/pine-tv-taiwan-v6-screener-rights-terms-20261207) fits it for
// all eight rights issues alone and nine of the eleven with a cash dividend
// on the same day; TradingView prices 1605's from the ex-rights day's own
// close and leaves 5284's out. With a stock dividend on the same day only
// 2614's fits, where the two ratios compound; the other five match no
// formula of these terms and stay pending. Volume follows the price as for a
// split (testdata/pine-tv-taiwan-v6-screener-volume-20261207).
//
// Stocks with registered share actions keep them; this covers the others in
// the default basis from the dividend policy (TaiwanStockDividend).

// pineStockDividendHistory is true when a stock has a stock dividend or a
// rights issue whose ex-rights day is on or before the analysis date ($2),
// so the chart asks for the default adjustment.
const pineStockDividendHistory = `EXISTS(SELECT 1 FROM dataset_records WHERE symbol=$1 AND dataset='TaiwanStockDividend'
	AND payload->>'StockExDividendTradingDate' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
	AND (payload->>'StockExDividendTradingDate')::date<=NULLIF($2,'')::date
	AND (floor((COALESCE((payload->>'StockEarningsDistribution')::numeric,0)
		+COALESCE((payload->>'StockStatutorySurplus')::numeric,0))*100)>0
		OR COALESCE(NULLIF(payload->>'CashIncreaseSubscriptionRate','')::numeric,0)>0
		AND COALESCE(NULLIF(payload->>'CashIncreaseSubscriptionpRrice','')::numeric,0)>0))`

// pineStockDividendRows lists each ex-rights day after $2 and through $3 with
// its new shares per thousand, its subscription rate per hundred shares and
// price, from the latest announcement visible by $3, and the last close
// before the day.
const pineStockDividendRows = `SELECT date::text,free,rate,price,
	COALESCE((SELECT p.close::float8 FROM prices p WHERE p.symbol=$1 AND p.date<latest.date AND p.close>0
		ORDER BY p.date DESC LIMIT 1),0)
	FROM (
	SELECT DISTINCT ON (payload->>'StockExDividendTradingDate')
		(payload->>'StockExDividendTradingDate')::date AS date,
		floor((COALESCE((payload->>'StockEarningsDistribution')::numeric,0)
			+COALESCE((payload->>'StockStatutorySurplus')::numeric,0))*100)::bigint AS free,
		COALESCE(NULLIF(payload->>'CashIncreaseSubscriptionRate','')::numeric,0)::float8 AS rate,
		COALESCE(NULLIF(payload->>'CashIncreaseSubscriptionpRrice','')::numeric,0)::float8 AS price
	FROM dataset_records WHERE symbol=$1 AND dataset='TaiwanStockDividend'
		AND payload->>'StockExDividendTradingDate' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
		AND (payload->>'StockExDividendTradingDate')::date>$2::date
		AND (payload->>'StockExDividendTradingDate')::date<=$3::date
		AND COALESCE(NULLIF(payload->>'AnnouncementDate',''),payload->>'StockExDividendTradingDate')<=to_char($3::date,'YYYY-MM-DD')
	ORDER BY payload->>'StockExDividendTradingDate',payload->>'AnnouncementDate' DESC,
		payload->>'AnnouncementTime' DESC NULLS LAST,revision DESC
) latest WHERE free>0 OR rate>0 AND price>0 ORDER BY date`

// addStockDividendFactors adds the stock dividends and rights issues of the
// default basis that no registered action already covers on the same day.
// The price factors are the ones of the verified share actions
// (pineShareAction).
func addStockDividendFactors(ctx context.Context, tx pgx.Tx, code, from, end string, cutoff int64, factors map[string]pineFactor) error {
	rows, err := tx.Query(ctx, pineStockDividendRows, code, from, end)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var day string
		var free int64
		var rate, issue, before float64
		if err = rows.Scan(&day, &free, &rate, &issue, &before); err != nil {
			return err
		}
		if _, exists := factors[day]; exists || !pineActionInWindow(day, from, end, cutoff) {
			continue
		}
		price := 1.0
		if free > 0 {
			price = pineShareAction{BaseShares: 1000, FreeShares: float64(free)}.priceFactor()
		}
		if rate > 0 && issue > 0 && before > 0 {
			price *= pineShareAction{PaidPerThousand: rate * 10, IssuePrice: issue, BeforeClose: before}.priceFactor()
		}
		if price != 1 {
			factors[day] = pineFactor{Date: day, Price: price, Volume: 1 / price}
		}
	}
	return rows.Err()
}
