package httpapi

import (
	"context"
	"math"

	"github.com/jackc/pgx/v5"
)

// TradingView's chart feed treats a Taiwan stock dividend as a split: the
// bars before the ex-rights day are divided by the share ratio, and volume
// multiplied by it. The Pine Screener scan of 2026-12-07
// (testdata/pine-tv-taiwan-v6-screener-prices-20261207) shows it for eleven
// TW50 stocks, for example Yuanta's 0.4 TWD of 2026-08-18 as 1040/1000 and
// its 0.3 TWD of 2025-08-12 as 1030/1000. Unlike request.splits()
// (pineSplitRows), the feed takes s TWD per NT$10 share as 100·s new shares
// per thousand without rounding them down, E.SUN's 0.10015129 TWD of
// 2025-07-22 as 1.010015, and rounds each inverse ratio to six decimals:
// First Financial's 0.25 TWD of 2025-08-07 is 0.975610, where the
// registered distributions' truncation gives 0.975609 and the fourth decimal
// of a close of 27.30 differs. With them every close of the probe's eleven
// stocks and of 3037 matches, through two compounded ratios.
//
// A cash capital increase with subscription by the shareholders is adjusted
// too, by the theoretical ex-rights ratio of the registered rights issues
// (pineShareAction): the last close before the ex-rights day, the
// subscription price and the subscription rate, which the dividend policy
// gives in shares per hundred. The scan of the same day
// (testdata/pine-tv-taiwan-v6-screener-rights-terms-20261207) fits it for
// all eight rights issues alone and nine of the eleven with a cash dividend
// on the same day; TradingView prices 1605's from the ex-rights day's own
// close, and 5284's was announced again (pineRepeatedRights). With a stock
// dividend on the same day the two ratios compound. TradingView's own of
// 2026-12-28 for fifteen such days are these for seven of them to 2e-6; for
// six it takes the free shares into the rights ratio as well and so counts
// them twice, 2017's of 2023-08-10 as 0.961538 x 0.927629, and nothing tells
// which; 7610's leaves the rights out and 9941's fits no terms. Volume
// follows the price as for a split
// (testdata/pine-tv-taiwan-v6-screener-volume-20261207).
//
// Stocks with registered share actions keep them; this covers the others from
// the dividend policy (TaiwanStockDividend). adjustment.splits is the chart's
// own basis (TradingView's of 2026-12-28 are equal for sixteen stocks), and
// adjustment.dividends has the day's cash dividend over the close before it
// besides. Both need the exchange to agree with the policy (exchangeAgrees).

// pineStockDividendHistory is true when a stock has a stock dividend or a
// rights issue whose ex-rights day is on or before the analysis date ($2),
// so the chart asks for the default adjustment.
const pineStockDividendHistory = `EXISTS(SELECT 1 FROM dataset_records WHERE symbol=$1 AND dataset='TaiwanStockDividend'
	AND payload->>'StockExDividendTradingDate' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
	AND (payload->>'StockExDividendTradingDate')::date<=NULLIF($2,'')::date
	AND (floor((COALESCE((payload->>'StockEarningsDistribution')::numeric,0)
		+COALESCE((payload->>'StockStatutorySurplus')::numeric,0))*100)>0
		OR COALESCE(NULLIF(payload->>'CashIncreaseSubscriptionRate','')::numeric,0)>0))`

// pineRepeatedRights is true for a rights issue (stated.date, stated.rate)
// whose ex-rights day was announced again within 90 days, mostly for a lower
// price after the stock had fallen: 1727's 8.623682261 shares per hundred at 81
// TWD of 2026-10-13 became the same at 48 of 2026-12-22. The exchange keeps both
// days in its results, but no rights were given on the first. The rate can move
// by a few shares, 3004's from 10.7205 to 10.6665. TradingView's prices of
// 2026-12-28 leave out the first day of all 19 such pairs asked since 2018, up to
// 86 days apart, from the second announcement on; of four pairs 100 to 180 days
// apart it leaves out one.
func pineRepeatedRights(end string) string {
	return `(stated.rate>0 AND EXISTS(SELECT 1 FROM dataset_records again WHERE again.symbol=$1 AND again.dataset='TaiwanStockDividend'
		AND again.payload->>'StockExDividendTradingDate'>stated.date::text
		AND again.payload->>'StockExDividendTradingDate'<=(stated.date+90)::text
		AND abs(COALESCE(NULLIF(again.payload->>'CashIncreaseSubscriptionRate','')::float8,0)-stated.rate)<=.01*stated.rate
		AND COALESCE(NULLIF(again.payload->>'AnnouncementDate',''),again.payload->>'StockExDividendTradingDate')<=to_char(` + end + `::date,'YYYY-MM-DD')))`
}

// pineSameDayCash is the cash dividend in TWD that goes with an ex-rights day
// (latest.date), and pineExchangeRights joins the exchange's own close before
// the day and what it took off it.
func pineSameDayCash(end string) string {
	return `COALESCE((SELECT (COALESCE((c.payload->>'CashEarningsDistribution')::numeric,0)
			+COALESCE((c.payload->>'CashStatutorySurplus')::numeric,0))::float8
		FROM dataset_records c WHERE c.symbol=$1 AND c.dataset='TaiwanStockDividend'
		AND c.payload->>'CashExDividendTradingDate'=latest.date::text
		AND COALESCE(NULLIF(c.payload->>'AnnouncementDate',''),c.payload->>'CashExDividendTradingDate')<=to_char(` + end + `::date,'YYYY-MM-DD')
		ORDER BY c.payload->>'AnnouncementDate' DESC,c.payload->>'AnnouncementTime' DESC NULLS LAST,c.revision DESC LIMIT 1),0)`
}

const pineExchangeRights = `LEFT JOIN LATERAL (SELECT (r.payload->>'before_price')::float8 AS before,
		CASE WHEN jsonb_typeof(r.payload->'stock_and_cache_dividend')='number' THEN (r.payload->>'stock_and_cache_dividend')::float8 END AS taken
		FROM dataset_records r WHERE r.symbol=$1 AND r.dataset='TaiwanStockDividendResult'
		AND r.date=latest.date AND jsonb_typeof(r.payload->'before_price')='number' ORDER BY r.record_key LIMIT 1) exchange ON true`

// pineStockDividendRows lists each ex-rights day after $2 and through $3 with
// its new shares per thousand at a par value of NT$10, its subscription rate
// per hundred shares and price, from the latest announcement visible by $3,
// whether the rights issue was announced again, the last close before the day
// (the exchange's own where the site has no price), the cash dividend of the
// same day and the exchange's prices.
var pineStockDividendRows = `SELECT latest.date::text,free,rate,price,repeated,
	COALESCE((SELECT p.close::float8 FROM prices p WHERE p.symbol=$1 AND p.date<latest.date AND p.close>0
		ORDER BY p.date DESC LIMIT 1),exchange.before,0),
	` + pineSameDayCash("$3") + `,exchange.before,exchange.taken
	FROM (SELECT stated.*,` + pineRepeatedRights("$3") + ` AS repeated FROM (
	SELECT DISTINCT ON (payload->>'StockExDividendTradingDate')
		(payload->>'StockExDividendTradingDate')::date AS date,
		((COALESCE((payload->>'StockEarningsDistribution')::numeric,0)
			+COALESCE((payload->>'StockStatutorySurplus')::numeric,0))*100)::float8 AS free,
		COALESCE(NULLIF(payload->>'CashIncreaseSubscriptionRate','')::numeric,0)::float8 AS rate,
		COALESCE(NULLIF(payload->>'CashIncreaseSubscriptionpRrice','')::numeric,0)::float8 AS price
	FROM dataset_records WHERE symbol=$1 AND dataset='TaiwanStockDividend'
		AND payload->>'StockExDividendTradingDate' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
		AND (payload->>'StockExDividendTradingDate')::date>$2::date
		AND (payload->>'StockExDividendTradingDate')::date<=$3::date
		AND COALESCE(NULLIF(payload->>'AnnouncementDate',''),payload->>'StockExDividendTradingDate')<=to_char($3::date,'YYYY-MM-DD')
	ORDER BY payload->>'StockExDividendTradingDate',payload->>'AnnouncementDate' DESC,
		payload->>'AnnouncementTime' DESC NULLS LAST,revision DESC
) stated) latest ` + pineExchangeRights + ` WHERE free>0 OR rate>0 ORDER BY latest.date`

// pineShareTerms are what the dividend policy states for an ex-rights day: the
// free shares and the subscribed ones of each share held, the subscription
// price and the cash dividend in TWD.
type pineShareTerms struct {
	Free, Paid, Issue, Cash float64
	Repeated                bool
}

// exchangeAgrees tells whether the value the exchange took off the last close,
// for rights and dividend together, is the one of the terms. All 919 days of
// 2021-08 to 2026-12 with free shares and no subscription agree to a cent. The
// exchange counts every new share of a rights issue, also those for the
// employees and the public, which the policy's rate leaves out: of 566 days
// the shareholders' part is 75 or 80 % for 552 and at most 90 % for eleven.
func (t pineShareTerms) exchangeAgrees(before, value float64) bool {
	taken := func(part float64) float64 {
		paid := t.Paid / part
		return before - (before-t.Cash+paid*t.Issue)/(1+t.Free+paid)
	}
	const cent = .01
	if t.Issue <= 0 {
		// A rate without a price is either a price still to be set, which the
		// exchange's value tells, or the free shares stated twice (2363's 10 per
		// hundred of 2022-08-24).
		t.Paid = 0
	}
	all, most := taken(1), taken(.6)
	return value >= min(all, most)-cent && value <= max(all, most)+cent
}

// subscriptionPrice is the subscription price of a rights issue whose policy
// states a rate and no price, which is often set after the announcement, read
// off the exchange's prices: the shareholders' part of the issue is 75 or 80 %,
// and only one of them gives a price in tenths. It is right for 528 of the 565
// known prices that agree with the exchange, and tells nothing for the others.
// 1316's is 12 TWD on 2025-01-09, as TradingView's 0.9744. It is 0 when the
// exchange took off no more than the other terms.
func (t pineShareTerms) subscriptionPrice(before, taken *float64) float64 {
	if t.Paid <= 0 || t.Issue > 0 || before == nil || taken == nil || t.exchangeAgrees(*before, *taken) {
		return t.Issue
	}
	found := 0.0
	for _, part := range []float64{.75, .8} {
		paid := t.Paid / part
		price := ((*before-*taken)*(1+t.Free+paid) - *before + t.Cash) / paid
		tenths := math.Round(price*10) / 10
		if tenths <= 0 || math.Abs(price-tenths) > max(1e-4, 3e-6*(1+paid)/paid) {
			continue
		}
		if found > 0 {
			return 0
		}
		found = tenths
	}
	return found
}

// addStockDividendFactors adds the stock dividends and rights issues that no
// registered action already covers on the same day, and returns their terms.
// A rights issue's price factor is the one of the verified share actions
// (pineShareAction); a stock dividend's is rounded where theirs is
// truncated. The dividend is stated in TWD on the par value: 5314's
// 1.5785146805 of 2026-08-14, at NT$0.5, makes 4.157 shares of one and
// TradingView's 0.240556. A day needs one whole new share per thousand. A right
// to pay more than the last close is worth nothing: TradingView's of eight of
// the ten such days since 2022 is 1, 2237's of 2024-01-22 at 36 TWD over 30.5
// among them, and it raises the earlier prices for 1312 and 5548 only.
func addStockDividendFactors(ctx context.Context, tx pgx.Tx, code, from, end string, cutoff int64, factors map[string]pineFactor, par pinePar) (map[string]pineShareTerms, error) {
	rows, err := tx.Query(ctx, pineStockDividendRows, code, from, end)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	stated := map[string]pineShareTerms{}
	for rows.Next() {
		var day string
		var free, rate, issue, before, cash float64
		var repeated bool
		var exchangeBefore, taken *float64
		if err = rows.Scan(&day, &free, &rate, &issue, &repeated, &before, &cash, &exchangeBefore, &taken); err != nil {
			return nil, err
		}
		if _, exists := factors[day]; exists || !pineActionInWindow(day, from, end, cutoff) {
			continue
		}
		price := 1.0
		free *= 10 / par.before(day)
		terms := pineShareTerms{Free: free / 1000, Paid: rate / 100, Issue: issue, Cash: cash, Repeated: repeated}
		terms.Issue = terms.subscriptionPrice(exchangeBefore, taken)
		stated[day] = terms
		if free >= 1 {
			price = math.Round(1e6*1000/(1000+free)) / 1e6
		}
		if rate > 0 && terms.Issue > 0 && terms.Issue < before && !repeated {
			price *= pineShareAction{PaidPerThousand: rate * 10, IssuePrice: terms.Issue, BeforeClose: before}.priceFactor()
		}
		if price != 1 {
			factors[day] = pineFactor{Date: day, Price: price, Volume: 1 / price}
		}
	}
	return stated, rows.Err()
}
