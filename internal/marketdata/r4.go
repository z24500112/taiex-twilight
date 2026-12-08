package marketdata

import (
	"context"
	"fmt"
	"log"
	"math/big"
	"sort"
	"strings"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/provider"
	"twstock/internal/r4"
)

// R4 崩盤破底反轉判讀: after each close the market worker assembles the next
// trading day's ten model inputs from the site's data and publishes the
// day's reading once all are present (internal/r4). A day is never skipped:
// one missing any input waits, and the days after it wait behind it. No
// value is filled with zero or carried over from an earlier day.

type r4State struct {
	running atomic.Bool
	capAt   time.Time // last homepage market cap request
}

// Keys of the inputs a waiting day lacks, as the API reports them.
const (
	R4MissingTAIEX     = "taiex"       // 加權指數日線
	R4MissingOTC       = "otc"         // 櫃買指數收盤
	R4MissingCash      = "foreignCash" // 外資現貨買賣超
	R4MissingMargin    = "margin"      // 上市融資金額
	R4MissingTXOI      = "txOI"        // 臺指期外資未平倉
	R4MissingMarketCap = "marketCap"   // 上市總市值
)

const (
	r4FirstLook      = "15:00" // a day's inputs are looked for from this time
	r4CashFallback   = "16:00" // after which the cash flow is asked of FinMind directly
	r4MarginFallback = "21:30"
	r4CapInterval    = 20 * time.Minute
)

// r4Tick runs one R4 step in the background; a step still running is not
// started twice.
func (w *Worker) r4Tick(ctx context.Context, now time.Time) {
	if !w.r4.running.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer w.r4.running.Store(false)
		work, cancel := context.WithTimeout(ctx, 10*time.Minute)
		defer cancel()
		if e := w.R4Step(work, now); e != nil && ctx.Err() == nil {
			log.Printf("r4: %v", e)
		}
	}()
}

// R4Step brings the published readings up to date.
func (w *Worker) R4Step(ctx context.Context, now time.Time) error {
	repo := r4.Repo{DB: w.S.DB}
	if ok, e := repo.Imported(ctx); e != nil || !ok {
		return e
	}
	if stale, e := repo.Stale(ctx); e != nil {
		return e
	} else if stale {
		n, e := repo.Publish(ctx, "")
		if e != nil {
			return e
		}
		log.Printf("r4: recalculated %d readings with %s", n, r4.EngineVersion)
	}
	last, e := repo.LastInputDate(ctx)
	if e != nil {
		return e
	}
	if e = w.r4MarketCaps(ctx, repo, last, now); e != nil {
		log.Printf("r4 market cap: %v", e)
	}
	for ctx.Err() == nil {
		next, e := w.r4NextDay(ctx, last, now)
		if e != nil || next == "" {
			return e
		}
		due, e := repo.NextAttempt(ctx, next)
		if e != nil || now.Before(due) {
			return e
		}
		row, sources, missing, e := w.r4Gather(ctx, next, now)
		if e != nil {
			return repo.Waiting(ctx, next, missing, "資料讀取失敗："+e.Error(), r4Retry(next, now))
		}
		if len(missing) > 0 {
			return repo.Waiting(ctx, next, missing, "必要資料未齊，尚未產生判讀", r4Retry(next, now))
		}
		if e = repo.AddDay(ctx, row, sources); e != nil {
			if err := repo.Waiting(ctx, next, nil, "判讀計算未通過："+e.Error(), r4Retry(next, now)); err != nil {
				return err
			}
			return e
		}
		log.Printf("r4: published %s", next)
		last = next
	}
	return ctx.Err()
}

// r4NextDay is the first trading day after last whose inputs may be looked
// for now, or "".
func (w *Worker) r4NextDay(ctx context.Context, last string, now time.Time) (string, error) {
	var next *string
	if e := w.S.DB.QueryRow(ctx, `SELECT min(date)::text FROM market_calendar WHERE is_open AND date>$1::date`, last).Scan(&next); e != nil {
		return "", e
	}
	if next == nil || now.Before(stamp(*next, r4FirstLook)) {
		return "", nil
	}
	return *next, nil
}

// r4Retry looks again every 10 minutes on the evening of the day, every 30
// minutes for three days and every two hours after that.
func r4Retry(date string, now time.Time) time.Time {
	switch {
	case now.Before(Day(date).Add(30 * time.Hour)): // until 06:00 the next morning
		return now.Add(10 * time.Minute)
	case now.Before(Day(date).Add(72 * time.Hour)):
		return now.Add(30 * time.Minute)
	}
	return now.Add(2 * time.Hour)
}

// exactYi converts an amount in NTD to NTD 100 million, rounding only once.
func exactYi(ntd *big.Rat) float64 {
	f, _ := new(big.Rat).Quo(ntd, big.NewRat(100_000_000, 1)).Float64()
	return f
}

func wholeNumber(text string) (*big.Rat, bool) {
	r, ok := new(big.Rat).SetString(strings.TrimSpace(text))
	return r, ok && r.IsInt()
}

func numberText(row map[string]any, key string) string {
	if n := provider.N(row, key); n != nil {
		return big.NewFloat(*n).Text('f', -1)
	}
	return ""
}

// r4Gather assembles one day's inputs. The index bars and the market-wide
// cash and margin data are the site's own; TX open interest is read from
// FinMind; the listed market cap comes from the archived TWSE homepage
// values. Cash and margin are asked of FinMind directly when the site's
// nightly import has not stored the day yet.
func (w *Worker) r4Gather(ctx context.Context, date string, now time.Time) (r4.Row, map[string]any, []string, error) {
	row := r4.Row{Date: date}
	sources := map[string]any{}
	var missing []string
	bar := func(product string) (o, h, l, c float64, ok bool, e error) {
		e = w.S.DB.QueryRow(ctx, `SELECT (payload->>'open')::float8,(payload->>'high')::float8,(payload->>'low')::float8,(payload->>'close')::float8
      FROM market_bars WHERE product=$1 AND contract='' AND resolution='day' AND session='day' AND source_kind='official' AND trading_date=$2
       AND jsonb_typeof(payload->'open')='number' AND jsonb_typeof(payload->'high')='number' AND jsonb_typeof(payload->'low')='number' AND jsonb_typeof(payload->'close')='number'
      ORDER BY revision DESC LIMIT 1`, product, date).Scan(&o, &h, &l, &c)
		if e == pgx.ErrNoRows {
			return 0, 0, 0, 0, false, nil
		}
		return o, h, l, c, e == nil, e
	}
	o, h, l, c, ok, e := bar("TAIEX")
	if e != nil {
		return row, nil, nil, e
	}
	if ok {
		row.Open, row.High, row.Low, row.Close = o, h, l, c
		sources["taiex"] = "本站加權指數正式日線（FinMind TaiwanStockPrice TAIEX）"
	} else {
		missing = append(missing, R4MissingTAIEX)
	}
	if _, _, _, c, ok, e = bar("TPEX"); e != nil {
		return row, nil, nil, e
	} else if ok {
		row.OTC = &c
		sources["otc"] = "本站櫃買指數正式日線（FinMind TaiwanStockPrice TPEx）"
	} else {
		missing = append(missing, R4MissingOTC)
	}

	var client *provider.Client
	finmind := func() (*provider.Client, error) {
		if client == nil {
			var e error
			if client, e = w.client(ctx, false); e != nil {
				return nil, e
			}
		}
		return client, nil
	}
	fetchDay := func(dataset, dataID string) ([]map[string]any, error) {
		c, e := finmind()
		if e != nil {
			return nil, e
		}
		rows, e := c.Fetch(ctx, dataset, dataID, date, date)
		if e != nil {
			return nil, e
		}
		var out []map[string]any
		for _, r := range rows {
			if provider.S(r, "date") == date {
				out = append(out, r)
			}
		}
		return out, nil
	}
	named := func(rows []map[string]any, key string, names ...string) (map[string]any, error) {
		var found []map[string]any
		for _, r := range rows {
			for _, n := range names {
				if provider.S(r, key) == n {
					found = append(found, r)
				}
			}
		}
		if len(found) > 1 {
			return nil, fmt.Errorf("%s %v 有重複資料列", date, names)
		}
		if len(found) == 0 {
			return nil, nil
		}
		return found[0], nil
	}

	// Foreign investors excluding foreign dealers: FinMind's Foreign_Investor.
	var buy, sell string
	e = w.S.DB.QueryRow(ctx, `SELECT payload->>'buy',payload->>'sell' FROM dataset_records
     WHERE dataset='TaiwanStockTotalInstitutionalInvestors' AND symbol='' AND date=$1 AND payload->>'name'='Foreign_Investor'`, date).Scan(&buy, &sell)
	cashSource := "本站市場三大法人（FinMind TaiwanStockTotalInstitutionalInvestors，Foreign_Investor 買進－賣出）"
	if e == pgx.ErrNoRows && !now.Before(stamp(date, r4CashFallback)) {
		rows, err := fetchDay("TaiwanStockTotalInstitutionalInvestors", "")
		if err != nil {
			log.Printf("r4 %s cash: %v", date, err)
		} else if r, err := named(rows, "name", "Foreign_Investor"); err != nil {
			return row, nil, nil, err
		} else if r != nil {
			buy, sell, e = numberText(r, "buy"), numberText(r, "sell"), nil
			cashSource = "FinMind TaiwanStockTotalInstitutionalInvestors 直接查詢（本站例行匯入尚未收錄此日）"
		}
	} else if e != nil && e != pgx.ErrNoRows {
		return row, nil, nil, e
	}
	if b, okB := wholeNumber(buy); e == nil && okB {
		if s, okS := wholeNumber(sell); okS && new(big.Rat).Sub(b, s).Num().IsInt64() {
			cash := new(big.Rat).Sub(b, s).Num().Int64()
			row.CashNTD = &cash
			sources["foreignCash"] = cashSource
		}
	}
	if row.CashNTD == nil {
		missing = append(missing, R4MissingCash)
	}

	// Listed margin purchase balance in NTD: MarginPurchaseMoney's TodayBalance.
	var balance string
	e = w.S.DB.QueryRow(ctx, `SELECT payload->>'TodayBalance' FROM dataset_records
     WHERE dataset='TaiwanStockTotalMarginPurchaseShortSale' AND symbol='' AND date=$1 AND payload->>'name'='MarginPurchaseMoney'`, date).Scan(&balance)
	marginSource := "本站市場融資融券（FinMind TaiwanStockTotalMarginPurchaseShortSale，MarginPurchaseMoney 今日餘額）"
	if e == pgx.ErrNoRows && !now.Before(stamp(date, r4MarginFallback)) {
		rows, err := fetchDay("TaiwanStockTotalMarginPurchaseShortSale", "")
		if err != nil {
			log.Printf("r4 %s margin: %v", date, err)
		} else if r, err := named(rows, "name", "MarginPurchaseMoney"); err != nil {
			return row, nil, nil, err
		} else if r != nil {
			balance, e = numberText(r, "TodayBalance"), nil
			marginSource = "FinMind TaiwanStockTotalMarginPurchaseShortSale 直接查詢（本站例行匯入尚未收錄此日）"
		}
	} else if e != nil && e != pgx.ErrNoRows {
		return row, nil, nil, e
	}
	if v, ok := wholeNumber(balance); e == nil && ok && v.Sign() > 0 {
		row.MarginYi = ptr(exactYi(v))
		sources["margin"] = marginSource
	} else {
		missing = append(missing, R4MissingMargin)
	}

	// Foreign investors' gross TX open interest.
	if rows, err := fetchDay("TaiwanFuturesInstitutionalInvestors", "TX"); err != nil {
		log.Printf("r4 %s TX open interest: %v", date, err)
	} else if r, err := named(rows, "institutional_investors", "外資", "外資及陸資"); err != nil {
		return row, nil, nil, err
	} else if r != nil {
		l, okL := wholeNumber(numberText(r, "long_open_interest_balance_volume"))
		s, okS := wholeNumber(numberText(r, "short_open_interest_balance_volume"))
		if okL && okS && l.Sign() >= 0 && s.Sign() >= 0 {
			long, short := l.Num().Int64(), s.Num().Int64()
			row.LongOI, row.ShortOI = &long, &short
			sources["txOI"] = "FinMind TaiwanFuturesInstitutionalInvestors（TX，外資多空未平倉口數）"
		}
	}
	if row.LongOI == nil {
		missing = append(missing, R4MissingTXOI)
	}

	cap, e := r4.Repo{DB: w.S.DB}.MarketCap(ctx, date)
	if e != nil {
		return row, nil, nil, e
	}
	if cap != nil {
		row.MarketCapYi = cap
		sources["marketCap"] = "證交所首頁上市總市值（values.json，每日封存）"
	} else {
		missing = append(missing, R4MissingMarketCap)
	}
	if len(missing) == 0 {
		if e = r4.Validate([]r4.Row{row}); e != nil {
			return row, nil, []string{R4MissingTAIEX}, e
		}
	}
	return row, sources, missing, nil
}

// r4MarketCaps archives the TWSE homepage market cap window when a trading
// day after the last stored input still lacks its value.
func (w *Worker) r4MarketCaps(ctx context.Context, repo r4.Repo, last string, now time.Time) error {
	if now.Sub(w.r4.capAt) < r4CapInterval {
		return nil
	}
	today := now.In(Taipei).Format("2006-01-02")
	rows, e := w.S.DB.Query(ctx, `SELECT c.date::text FROM market_calendar c WHERE c.is_open AND c.date>$1::date AND c.date<=$2::date
     AND NOT EXISTS(SELECT 1 FROM r4_market_caps m WHERE m.date=c.date) ORDER BY 1`, last, today)
	if e != nil {
		return e
	}
	var lacking []string
	for rows.Next() {
		var d string
		if e = rows.Scan(&d); e != nil {
			rows.Close()
			return e
		}
		if d < today || !now.Before(stamp(d, r4FirstLook)) {
			lacking = append(lacking, d)
		}
	}
	rows.Close()
	if e = rows.Err(); e != nil || len(lacking) == 0 {
		return e
	}
	w.r4.capAt = now
	window, e := provider.NewOfficialWithStore(w.S).MarketCaps(ctx)
	if e != nil {
		return e
	}
	days := make([]string, 0, len(window.Values))
	for d := range window.Values {
		days = append(days, d)
	}
	sort.Strings(days)
	for _, d := range days {
		same, e := repo.SaveMarketCap(ctx, d, window.Values[d], "twse_home", window.Anchor, window.SHA256)
		if e != nil {
			return e
		}
		if !same {
			log.Printf("r4 market cap %s: homepage now shows %v; the value already used is kept", d, window.Values[d])
		}
	}
	return nil
}
