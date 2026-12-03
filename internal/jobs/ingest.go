package jobs

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"
	"twstock/internal/provider"
	"twstock/internal/store"
)

var stockCode = regexp.MustCompile(`^\d{4}$`)
var etfCode = regexp.MustCompile(`^00[0-9]{2,4}[A-Z]?$`)
var datasetNames = map[string]string{"prices": "TaiwanStockPrice", "institutions": "TaiwanStockInstitutionalInvestorsBuySell", "shares": "TaiwanStockShareholding", "broker": "TaiwanStockBrokerDailyConcentration"}

func (w *Worker) syncMaster(ctx context.Context, c *provider.Client, start, end string) error {
	rows, e := c.Fetch(ctx, "TaiwanStockInfo", "", "", "")
	if e != nil {
		return e
	}
	grouped := map[string][]map[string]any{}
	for _, r := range rows {
		symbol, market := provider.S(r, "stock_id"), provider.S(r, "type")
		if market != "twse" && market != "tpex" && market != "emerging" {
			continue
		}
		if !stockCode.MatchString(symbol) && !etfCode.MatchString(symbol) {
			continue
		}
		// Four-digit corporate stocks and explicitly identified ETFs only.
		ind := provider.S(r, "industry_category")
		if strings.Contains(ind, "特別股") || strings.Contains(ind, "存託") || strings.Contains(ind, "受益證券") {
			continue
		}
		if !stockCode.MatchString(symbol) && !strings.Contains(strings.ToUpper(ind), "ETF") {
			continue
		}
		grouped[symbol] = append(grouped[symbol], r)
	}
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	rev, e := w.S.Revision(ctx)
	if e != nil {
		return e
	}
	for symbol, rs := range grouped {
		sort.Slice(rs, func(i, j int) bool { return provider.S(rs[i], "date") < provider.S(rs[j], "date") })
		r := rs[len(rs)-1]
		kind := "stock"
		if strings.Contains(strings.ToUpper(provider.S(r, "industry_category")), "ETF") {
			kind = "etf"
		}
		_, e = tx.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind,industry) VALUES($1,$2,$3,$4,$5)
  ON CONFLICT(symbol) DO UPDATE SET name=excluded.name,market=CASE WHEN EXISTS(SELECT 1 FROM official_listing_state WHERE symbol=$1) THEN instruments.market ELSE excluded.market END,kind=excluded.kind,industry=excluded.industry,updated_at=now()`,
			symbol, provider.S(r, "stock_name"), provider.S(r, "type"), kind, provider.S(r, "industry_category"))
		if e != nil {
			return e
		}
		var official bool
		if e = tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM official_listing_state WHERE symbol=$1)", symbol).Scan(&official); e != nil {
			return e
		}
		from := "1900-01-01"
		for i, r := range rs {
			if official {
				break
			}
			var until *string
			if i < len(rs)-1 {
				v := provider.S(r, "date")
				if v != "" {
					until = &v
				}
			}
			_, e = tx.Exec(ctx, `INSERT INTO market_periods(symbol,market,from_date,to_date,source) VALUES($1,$2,$3,$4,'finmind')
   ON CONFLICT(symbol,market,from_date) DO UPDATE SET to_date=excluded.to_date`, symbol, provider.S(r, "type"), from, until)
			if e != nil {
				return e
			}
			if until != nil {
				d, err := time.Parse("2006-01-02", *until)
				if err == nil {
					from = d.AddDate(0, 0, 1).Format("2006-01-02")
				}
			}
		}
		if e = store.Raw(ctx, tx, "finmind", "instruments", symbol, end, rs, rev); e != nil {
			return e
		}
	}
	if e = tx.Commit(ctx); e != nil {
		return e
	}
	if e = w.waitProvider(ctx); e != nil {
		return e
	}
	delisted, e := c.Fetch(ctx, "TaiwanStockDelisting", "", "", "")
	if e != nil {
		return e
	}
	if e = w.saveDelisting(ctx, delisted, start); e != nil {
		return e
	}
	if e = w.waitProvider(ctx); e != nil {
		return e
	}
	return w.syncCalendar(ctx, c, start, end)
}
func (w *Worker) syncCalendar(ctx context.Context, c *provider.Client, start, end string) error {
	rows, e := c.Fetch(ctx, "TaiwanStockTradingDate", "", start, end)
	if e != nil {
		return e
	}
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	for _, r := range rows {
		d := provider.S(r, "date")
		if len(d) != 10 {
			continue
		}
		_, e = tx.Exec(ctx, `INSERT INTO calendar(market,date,is_open,source) VALUES('all',$1,true,'finmind') ON CONFLICT(market,date) DO UPDATE SET is_open=true`, d)
		if e != nil {
			return e
		}
	}
	return tx.Commit(ctx)
}
func (w *Worker) saveDataset(ctx context.Context, symbol, dataset string, rows []map[string]any) error {
	if len(rows) == 0 {
		return nil
	}
	rev, e := w.S.Revision(ctx)
	if e != nil {
		return e
	}
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	var currentMarket string
	if e = tx.QueryRow(ctx, "SELECT market FROM instruments WHERE symbol=$1", symbol).Scan(&currentMarket); e != nil {
		return e
	}
	grouped := map[string][]map[string]any{}
	for _, r := range rows {
		date := provider.S(r, "date")
		if len(date) != 10 {
			continue
		}
		grouped[date] = append(grouped[date], r)
	}
	for date, rs := range grouped {
		if e = store.Raw(ctx, tx, "finmind", dataset, symbol, date, rs, rev); e != nil {
			return e
		}
		r := rs[0]
		switch dataset {
		case "prices":
			market := currentMarket
			tx.QueryRow(ctx, `SELECT market FROM market_periods WHERE symbol=$1 AND from_date<=$2 AND (to_date IS NULL OR to_date>=$2) ORDER BY from_date DESC LIMIT 1`, symbol, date).Scan(&market)
			open, prev := provider.N(r, "open"), (*float64)(nil)
			if market == "emerging" {
				prev = open
				open = nil
			}
			volume := provider.I(r, "Trading_Volume")
			if volume == nil {
				continue
			}
			_, e = tx.Exec(ctx, `INSERT INTO prices(symbol,date,open,high,low,close,previous_average,volume,amount,change,market,source,revision)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'finmind',$12)
   ON CONFLICT(symbol,date) DO UPDATE SET open=excluded.open,high=excluded.high,low=excluded.low,close=excluded.close,
   previous_average=excluded.previous_average,volume=excluded.volume,amount=excluded.amount,change=excluded.change,market=excluded.market,source=excluded.source,revision=excluded.revision,updated_at=now()
   WHERE (prices.open,prices.high,prices.low,prices.close,prices.previous_average,prices.volume,prices.amount,prices.change,prices.market)
   IS DISTINCT FROM (excluded.open,excluded.high,excluded.low,excluded.close,excluded.previous_average,excluded.volume,excluded.amount,excluded.change,excluded.market)`,
				symbol, date, open, provider.N(r, "max"), provider.N(r, "min"), provider.N(r, "close"), prev, *volume, provider.N(r, "Trading_money"), provider.N(r, "spread"), market, rev)
			if e == nil {
				_, e = tx.Exec(ctx, `INSERT INTO calendar(market,date,is_open,source) VALUES($1,$2,true,'finmind-price') ON CONFLICT(market,date) DO NOTHING`, market, date)
			}
		case "institutions":
			var tb, ts, fb, fs, db, ds *int64
			add := func(p **int64, v *int64) {
				if v == nil {
					return
				}
				if *p == nil {
					x := int64(0)
					*p = &x
				}
				**p += *v
			}
			for _, row := range rs {
				buy, sell := provider.I(row, "buy"), provider.I(row, "sell")
				switch provider.S(row, "name") {
				case "Investment_Trust":
					tb, ts = buy, sell
				case "Foreign_Investor", "Foreign_Dealer_Self":
					add(&fb, buy)
					add(&fs, sell)
				case "Dealer_self", "Dealer_Hedging":
					add(&db, buy)
					add(&ds, sell)
				}
			}
			_, e = tx.Exec(ctx, `INSERT INTO institutional(symbol,date,trust_buy,trust_sell,foreign_buy,foreign_sell,dealer_buy,dealer_sell,source,revision)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,'finmind',$9) ON CONFLICT(symbol,date) DO UPDATE SET
   trust_buy=excluded.trust_buy,trust_sell=excluded.trust_sell,foreign_buy=excluded.foreign_buy,foreign_sell=excluded.foreign_sell,
   dealer_buy=excluded.dealer_buy,dealer_sell=excluded.dealer_sell,revision=excluded.revision,source=excluded.source
   WHERE (institutional.trust_buy,institutional.trust_sell,institutional.foreign_buy,institutional.foreign_sell,institutional.dealer_buy,institutional.dealer_sell)
   IS DISTINCT FROM (excluded.trust_buy,excluded.trust_sell,excluded.foreign_buy,excluded.foreign_sell,excluded.dealer_buy,excluded.dealer_sell)`, symbol, date, tb, ts, fb, fs, db, ds, rev)
		case "shares":
			issued := provider.I(r, "NumberOfSharesIssued")
			if issued == nil || *issued <= 0 {
				continue
			}
			_, e = saveIssuedShares(ctx, tx, symbol, date, "finmind", issued, rev)
		case "broker":
			buy, sell, k := provider.I(r, "top_buy_volume"), provider.I(r, "top_sell_volume"), provider.I(r, "top_k")
			if buy == nil || sell == nil || k == nil || *k != 15 {
				return fmt.Errorf("主力資料缺欄位或 top_k 非 15")
			}
			_, e = tx.Exec(ctx, `INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) VALUES($1,$2,$3,$4,$5,'finmind',$6)
   ON CONFLICT(symbol,date) DO UPDATE SET top_buy=excluded.top_buy,top_sell=excluded.top_sell,top_k=excluded.top_k,revision=excluded.revision
   WHERE (broker_daily.top_buy,broker_daily.top_sell,broker_daily.top_k) IS DISTINCT FROM (excluded.top_buy,excluded.top_sell,excluded.top_k)`, symbol, date, buy, sell, k, rev)
		}
		if e != nil {
			return e
		}
	}
	return tx.Commit(ctx)
}
func marshal(v any) []byte { b, _ := json.Marshal(v); return b }
