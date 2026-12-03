package jobs

import (
	"context"
	"fmt"
	"github.com/jackc/pgx/v5"
	"strings"
	"time"
	"twstock/internal/provider"
	"twstock/internal/store"
)

func (w *Worker) officialDay(ctx context.Context, market, date string, institutions bool) (map[string]any, error) {
	rows, e := provider.NewOfficialWithStore(w.S).Daily(ctx, market, date, institutions)
	if e != nil {
		return nil, e
	}
	ds := "prices"
	if institutions {
		ds = "institutions"
	}
	if market == "emerging" {
		market = "tpex_emerging"
	}
	return w.saveOfficial(ctx, market, date, ds, rows)
}
func (w *Worker) officialShares(ctx context.Context, date string) (map[string]any, error) {
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-time.After(2 * time.Second):
	}
	rows, e := provider.NewOfficialWithStore(w.S).Shares(ctx, date)
	if e != nil {
		return nil, e
	}
	return w.saveOfficial(ctx, "twse", date, "shares", rows)
}

func (w *Worker) officialEmergingShares(ctx context.Context, date string) (map[string]any, error) {
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-time.After(2 * time.Second):
	}
	rows, err := provider.NewOfficialWithStore(w.S).EmergingShares(ctx, date)
	if err != nil {
		return nil, err
	}
	return w.saveOfficial(ctx, "tpex_emerging", date, "shares", rows)
}
func (w *Worker) saveOfficial(ctx context.Context, market, date, ds string, rows []map[string]any) (map[string]any, error) {
	rev, e := w.S.Revision(ctx)
	if e != nil {
		return nil, e
	}
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	source := market + "_official"
	priceMarket := market
	if market == "psb" {
		source, priceMarket = "tpex_psb_official", "emerging"
	}
	if market == "tpex_emerging" {
		priceMarket = "emerging"
	}
	added, compared, different := 0, 0, 0
	coverageRows := map[string]int{}
	for _, r := range rows {
		symbol := provider.S(r, "stock_id")
		var exists bool
		if e = tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM instruments WHERE symbol=$1)", symbol).Scan(&exists); e != nil {
			return nil, e
		}
		if !exists {
			continue
		}
		if e = store.Raw(ctx, tx, source, ds, symbol, date, r, rev); e != nil {
			return nil, e
		}
		number := func(keys ...string) *float64 {
			for _, key := range keys {
				if v := provider.N(r, key); v != nil {
					return v
				}
			}
			return nil
		}
		integer := func(keys ...string) *int64 {
			for _, key := range keys {
				if v := provider.I(r, key); v != nil {
					return v
				}
			}
			return nil
		}
		sum := func(a, b *int64) *int64 {
			if a == nil || b == nil {
				return nil
			}
			v := *a + *b
			return &v
		}
		switch ds {
		case "institutions":
			tb, ts := integer("投信買進股數", "投信買進"), integer("投信賣出股數", "投信賣出")
			if tb == nil || ts == nil {
				continue
			}
			fb, fs := integer("外資合計買進股數"), integer("外資合計賣出股數")
			db, de := integer("自營商合計買進股數"), integer("自營商合計賣出股數")
			if market == "twse" {
				fb = sum(integer("外陸資買進股數(不含外資自營商)"), integer("外資自營商買進股數"))
				fs = sum(integer("外陸資賣出股數(不含外資自營商)"), integer("外資自營商賣出股數"))
				db = sum(integer("自營商買進股數(自行買賣)"), integer("自營商買進股數(避險)"))
				de = sum(integer("自營商賣出股數(自行買賣)"), integer("自營商賣出股數(避險)"))
			}
			var oldBuy, oldSell *int64
			var oldSource string
			err := tx.QueryRow(ctx, "SELECT trust_buy,trust_sell,source FROM institutional WHERE symbol=$1 AND date=$2", symbol, date).Scan(&oldBuy, &oldSell, &oldSource)
			if err == nil {
				compared++
				if oldBuy == nil || oldSell == nil || *oldBuy != *tb || *oldSell != *ts {
					different++
				}
			} else if err != pgx.ErrNoRows {
				return nil, err
			}
			result, err := tx.Exec(ctx, `INSERT INTO institutional(symbol,date,trust_buy,trust_sell,foreign_buy,foreign_sell,dealer_buy,dealer_sell,source,revision)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(symbol,date) DO UPDATE SET
   trust_buy=excluded.trust_buy,trust_sell=excluded.trust_sell,foreign_buy=excluded.foreign_buy,foreign_sell=excluded.foreign_sell,
   dealer_buy=excluded.dealer_buy,dealer_sell=excluded.dealer_sell,revision=excluded.revision,source=excluded.source
   WHERE (institutional.source=excluded.source OR (
    (institutional.trust_buy IS NULL OR institutional.trust_sell IS NULL OR institutional.foreign_buy IS NULL OR institutional.foreign_sell IS NULL)
    AND excluded.trust_buy IS NOT NULL AND excluded.trust_sell IS NOT NULL AND excluded.foreign_buy IS NOT NULL AND excluded.foreign_sell IS NOT NULL AND excluded.dealer_buy IS NOT NULL AND excluded.dealer_sell IS NOT NULL))
   AND (institutional.trust_buy,institutional.trust_sell,institutional.foreign_buy,institutional.foreign_sell,institutional.dealer_buy,institutional.dealer_sell)
   IS DISTINCT FROM(excluded.trust_buy,excluded.trust_sell,excluded.foreign_buy,excluded.foreign_sell,excluded.dealer_buy,excluded.dealer_sell)`, symbol, date, tb, ts, fb, fs, db, de, source, rev)
			if err != nil {
				return nil, err
			}
			added += int(result.RowsAffected())
		case "prices":
			close, vol := number("收盤價", "收盤"), integer("成交股數")
			if vol == nil {
				continue
			}
			if close == nil && market != "psb" {
				amount, trades := number("成交金額", "成交金額(元)"), integer("成交筆數")
				if *vol != 0 || amount == nil || *amount != 0 || trades == nil || *trades != 0 {
					continue
				}
			}
			var old *float64
			var oldSource string
			err := tx.QueryRow(ctx, "SELECT close::float8,source FROM prices WHERE symbol=$1 AND date=$2", symbol, date).Scan(&old, &oldSource)
			if err == nil {
				compared++
				if (old == nil) != (close == nil) || (old != nil && close != nil && *old != *close) {
					different++
				}
			} else if err != pgx.ErrNoRows {
				return nil, err
			}
			change := number("漲跌價差", "漲跌")
			if change != nil && strings.Contains(provider.S(r, "漲跌(+/-)"), "-") {
				v := -*change
				change = &v
			}
			result, err := tx.Exec(ctx, `INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision,previous_average)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT(symbol,date) DO UPDATE SET
   open=excluded.open,high=excluded.high,low=excluded.low,close=excluded.close,volume=excluded.volume,amount=excluded.amount,change=excluded.change,
   market=excluded.market,revision=excluded.revision,previous_average=excluded.previous_average,updated_at=now()
   WHERE prices.source=excluded.source AND (prices.open,prices.high,prices.low,prices.close,prices.volume,prices.amount,prices.change,prices.previous_average)
   IS DISTINCT FROM(excluded.open,excluded.high,excluded.low,excluded.close,excluded.volume,excluded.amount,excluded.change,excluded.previous_average)`,
				symbol, date, number("開盤價", "開盤"), number("最高價", "最高"), number("最低價", "最低"), close, vol, number("成交金額", "成交金額(元)"), change, priceMarket, source, rev, number("前日均價"))
			if err != nil {
				return nil, err
			}
			added += int(result.RowsAffected())
			if market == "tpex" || market == "psb" {
				if issued := integer("發行股數"); issued != nil && *issued > 0 {
					if _, e = saveOfficialShares(ctx, tx, symbol, date, source, issued, rev); e != nil {
						return nil, e
					}
					if e = store.Raw(ctx, tx, source, "shares", symbol, date, map[string]any{"issued": *issued}, rev); e != nil {
						return nil, e
					}
				}
			}
		case "shares":
			issued := integer("發行股數")
			if issued == nil || *issued <= 0 {
				// A revised unavailable value retracts only our own prior value.
				// Other sources and the raw evidence remain preserved.
				if _, e = tx.Exec(ctx, "DELETE FROM shares WHERE symbol=$1 AND date=$2 AND source=$3", symbol, date, source); e != nil {
					return nil, e
				}
				_, e = tx.Exec(ctx, `INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows,message)
 VALUES($1,'shares',$2,$2,$3,'no_data',0,'官方原始發行股數為零或缺值，未用作股本分母')
 ON CONFLICT(symbol,dataset,start_date,end_date,source) DO UPDATE SET status=excluded.status,rows=0,message=excluded.message,checked_at=now()`, symbol, date, source)
				if e != nil {
					return nil, e
				}
				continue
			}
			var saved int
			if saved, e = saveOfficialShares(ctx, tx, symbol, date, source, issued, rev); e != nil {
				return nil, e
			}
			added += saved
		default:
			return nil, fmt.Errorf("unknown official dataset")
		}
		coverageRows[symbol]++
	}
	for symbol, count := range coverageRows {
		_, e = tx.Exec(ctx, `INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows,message)
  VALUES($1,$2,$3,$3,$4,'fetched',$5,'官方資料已保存；與 FinMind 差異保留於工作報告')
  ON CONFLICT(symbol,dataset,start_date,end_date,source) DO UPDATE SET status=excluded.status,rows=excluded.rows,message=excluded.message,checked_at=now()`, symbol, ds, date, source, count)
		if e != nil {
			return nil, e
		}
	}
	if len(rows) > 0 {
		_, e = tx.Exec(ctx, `INSERT INTO calendar(market,date,is_open,source) VALUES($1,$2,true,$3)
 ON CONFLICT(market,date) DO UPDATE SET source=excluded.source,is_open=true`, priceMarket, date, source)
		if e != nil {
			return nil, e
		}
	}
	if e = tx.Commit(ctx); e != nil {
		return nil, e
	}
	if w.Redis != nil {
		w.Redis.Incr(ctx, "query_generation")
	}
	return map[string]any{"market": market, "date": date, "dataset": ds, "added_or_updated": added, "compared": compared, "differences": different, "source_rows": len(rows)}, nil
}
func saveOfficialShares(ctx context.Context, tx pgx.Tx, symbol, date, source string, issued *int64, rev int64) (int, error) {
	return saveIssuedShares(ctx, tx, symbol, date, source, issued, rev)
}
