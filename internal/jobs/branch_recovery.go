package jobs

import (
	"context"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5"
	"math"
	"sort"
	"strings"
	"twstock/internal/provider"
	"twstock/internal/store"
)

type branchTick struct {
	Price  int64 `json:"price_1e4"`
	Shares int64 `json:"shares"`
}
type branchEvidence struct {
	URL            string
	Volume, Amount int64
	Ticks          []branchTick
	Totals         []provider.BrokerShares
	Levels         []map[string]any
}

const branchReport = "TaiwanStockTradingDailyReport"

func (w *Worker) missingBranch(ctx context.Context, j job, it downloadItem, c *provider.Client, ms int64) error {
	var volume, amount *int64
	var market, kind string
	err := w.S.DB.QueryRow(ctx, `SELECT p.volume,p.amount,coalesce(p.market,''),i.kind FROM instruments i LEFT JOIN prices p ON p.symbol=i.symbol AND p.date=$2 WHERE i.symbol=$1`, it.Symbol, it.Start).Scan(&volume, &amount, &market, &kind)
	if err != nil && err != pgx.ErrNoRows {
		return err
	}
	now := store.TaipeiNow()
	dayClosed := it.End < now.Format("2006-01-02") || (it.End == now.Format("2006-01-02") && now.Hour()*60+now.Minute() >= 18*60+10)
	if dayClosed && volume != nil && amount != nil && *volume == 0 && *amount == 0 {
		return w.completeDownload(ctx, j, it, "no_trades", nil, "當日日行情成交股數與金額均為零，分點無成交", ms, nil)
	}
	msg := "分點來源回覆空白；缺少可核對的當日成交量額"
	var evidence *branchEvidence
	if volume != nil && *volume > 0 {
		msg = fmt.Sprintf("當日成交 %d 股，來源尚缺券商分價明細", *volume)
		if amount != nil && *amount > 0 && market == "tpex" && kind == "etf" && strings.HasSuffix(it.Symbol, "B") {
			evidence, err = w.recoverBondBranches(ctx, c, it, *volume, *amount)
			if err != nil {
				var cooldown *store.SourceCooldownError
				if errors.As(err, &cooldown) {
					err = &provider.Error{Kind: "source_cooldown", Message: cooldown.Error(), RetryAfter: cooldown.RetryAfter}
				}
				var pe *provider.Error
				if errors.As(err, &pe) {
					if pe.Kind == "quota" {
						provider.BlockBudget(ctx, w.S, pe.RetryAfter)
					}
					if pe.QuotaWait() || pe.Kind == "auth" || pe.Kind == "disabled" || pe.Kind == "profile_required" {
						if e := w.retryItem(ctx, it, err); e != nil {
							return e
						}
						return err
					}
					if pe.Kind == "network" && it.Attempts < 3 {
						return w.retryItem(ctx, it, err)
					}
				}
				msg += "；" + err.Error()
			}
		}
	}
	// Keep the price-level gap visible even when complete daily broker totals exist.
	status := "source_missing"
	if evidence != nil {
		if len(evidence.Levels) > 0 {
			status = "fetched"
			msg = "富邦歷史分點與成交逐筆核對；各分點價量有唯一解"
		} else {
			status = "partial"
			msg = "已補全分點日合計；現有逐筆無法唯一對應各分點成交價位"
		}
	}
	return w.finishBranchEvidence(ctx, j, it, status, msg, evidence, ms)
}

func (w *Worker) recoverBondBranches(ctx context.Context, c *provider.Client, it downloadItem, volume, amount int64) (*branchEvidence, error) {
	totals, address, err := provider.HistoricalBrokerRanking(ctx, w.S, it.Symbol, it.Start)
	if err != nil {
		return nil, err
	}
	var buys, sells int64
	for _, b := range totals {
		buys += b.Buy
		sells += b.Sell
	}
	if buys != volume || sells != volume {
		return nil, fmt.Errorf("備援分點兩側合計未涵蓋全日成交")
	}
	// A ranking in lots alone cannot establish exact shares. Reconcile the tape against
	// the exchange's turnover, transaction count and traded value before accepting it.
	quotes, err := provider.NewOfficialWithStore(w.S).Daily(ctx, "tpex", it.Start, false)
	if err != nil {
		return nil, err
	}
	var count int64
	for _, q := range quotes {
		if provider.S(q, "stock_id") == it.Symbol && provider.S(q, "date") == it.Start {
			v, a, n := provider.I(q, "成交股數"), provider.I(q, "成交金額(元)"), provider.I(q, "成交筆數")
			if v != nil && a != nil && n != nil && *v == volume && *a == amount {
				count = *n
			}
			break
		}
	}
	if count <= 0 {
		return nil, fmt.Errorf("櫃買成交量額或筆數無法核對")
	}
	if err = w.waitProvider(ctx); err != nil {
		return nil, err
	}
	rows, err := c.Fetch(ctx, "TaiwanStockPriceTick", it.Symbol, it.Start, it.Start)
	if err != nil {
		return nil, err
	}
	if int64(len(rows)) != count {
		return nil, fmt.Errorf("逐筆筆數與櫃買中心不符")
	}
	ev := branchEvidence{URL: address, Volume: volume, Amount: amount, Totals: totals}
	var shares, value int64
	for _, r := range rows {
		q, p := provider.N(r, "volume"), provider.N(r, "deal_price")
		if provider.S(r, "stock_id") != it.Symbol || provider.S(r, "date") != it.Start || q == nil || p == nil || *q <= 0 || *q != math.Trunc(*q) || *q > 1e8 || *p <= 0 || *p > 1e6 {
			return nil, fmt.Errorf("逐筆日期、股數或價位不符")
		}
		t := branchTick{Price: int64(math.Round(*p * 10000)), Shares: int64(*q) * 1000}
		if t.Shares > volume-shares || t.Price > (math.MaxInt64-value)/t.Shares {
			return nil, fmt.Errorf("逐筆總額超出範圍")
		}
		shares += t.Shares
		value += t.Price * t.Shares
		ev.Ticks = append(ev.Ticks, t)
	}
	if shares != volume || amount > math.MaxInt64/10000 || value != amount*10000 {
		return nil, fmt.Errorf("逐筆股數或金額與櫃買中心不符")
	}
	ev.Levels = verifiedPriceLevels(it.Symbol, it.Start, totals, ev.Ticks)
	return &ev, nil
}

// A branch can own any subset of executions with its share count. Publish price
// levels only if every such subset has identical quantities at every price.
func verifiedPriceLevels(symbol, day string, totals []provider.BrokerShares, ticks []branchTick) []map[string]any {
	levels := []map[string]any{}
	if len(ticks) == 0 {
		return levels
	}
	prices := []int64{}
	index := map[int64]int{}
	for _, t := range ticks {
		if _, ok := index[t.Price]; !ok {
			index[t.Price] = len(prices)
			prices = append(prices, t.Price)
		}
	}
	byShares := map[int64][]int64{}
	if len(prices) > 1 {
		if len(ticks) > 16 {
			return levels
		}
		needed := map[int64]bool{}
		for _, b := range totals {
			needed[b.Buy] = true
			needed[b.Sell] = true
		}
		counts := make([]int64, len(prices))
		var subsets func(int, int64)
		subsets = func(i int, shares int64) {
			if i == len(ticks) {
				if !needed[shares] {
					return
				}
				old, seen := byShares[shares]
				if !seen {
					byShares[shares] = append([]int64(nil), counts...)
				} else if old != nil {
					for p, q := range old {
						if q != counts[p] {
							byShares[shares] = nil
							break
						}
					}
				}
				return
			}
			subsets(i+1, shares)
			t := ticks[i]
			k := index[t.Price]
			counts[k] += t.Shares
			subsets(i+1, shares+t.Shares)
			counts[k] -= t.Shares
		}
		subsets(0, 0)
	}
	quantity := func(shares int64) []int64 {
		if len(prices) == 1 {
			return []int64{shares}
		}
		return byShares[shares]
	}
	for _, b := range totals {
		buy, sell := quantity(b.Buy), quantity(b.Sell)
		if buy == nil || sell == nil {
			return []map[string]any{}
		}
		for i, p := range prices {
			if buy[i]+sell[i] > 0 {
				levels = append(levels, map[string]any{"date": day, "stock_id": symbol, "securities_trader_id": b.ID, "securities_trader": b.Name, "buy": buy[i], "sell": sell[i], "price": float64(p) / 10000})
			}
		}
	}
	// Independent subset checks must jointly account for every price on both sides.
	for _, p := range prices {
		var bought, sold, traded int64
		for _, t := range ticks {
			if t.Price == p {
				traded += t.Shares
			}
		}
		for _, r := range levels {
			if int64(math.Round(r["price"].(float64)*10000)) == p {
				bought += r["buy"].(int64)
				sold += r["sell"].(int64)
			}
		}
		if bought != traded || sold != traded {
			return []map[string]any{}
		}
	}
	sort.Slice(levels, func(i, j int) bool {
		a, b := levels[i], levels[j]
		if a["securities_trader_id"] == b["securities_trader_id"] {
			return a["price"].(float64) < b["price"].(float64)
		}
		return a["securities_trader_id"].(string) < b["securities_trader_id"].(string)
	})
	return levels
}

func (w *Worker) finishBranchEvidence(ctx context.Context, j job, it downloadItem, status, msg string, ev *branchEvidence, ms int64) error {
	// Save verified supplemental evidence and the original item result atomically.
	var rows []map[string]any
	var save func(pgx.Tx) error
	if ev != nil {
		rows = ev.Levels
		save = func(tx pgx.Tx) error {
			changed, e := tx.Exec(ctx, `INSERT INTO broker_branch_supplements(symbol,date,url,volume,amount,ticks,totals,levels,revision)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,(extract(epoch FROM clock_timestamp())*1000000)::bigint)
 ON CONFLICT(symbol,date) DO UPDATE SET url=excluded.url,volume=excluded.volume,amount=excluded.amount,ticks=excluded.ticks,totals=excluded.totals,levels=excluded.levels,revision=excluded.revision,fetched_at=now()
 WHERE (broker_branch_supplements.ticks,broker_branch_supplements.totals,broker_branch_supplements.levels) IS DISTINCT FROM (excluded.ticks,excluded.totals,excluded.levels)`,
				it.Symbol, it.Start, ev.URL, ev.Volume, ev.Amount, marshal(ev.Ticks), marshal(ev.Totals), marshal(ev.Levels))
			if e == nil && changed.RowsAffected() > 0 {
				_, e = tx.Exec(ctx, `SELECT nextval('data_revision_seq')`)
			}
			return e
		}
	}
	return w.completeDownloadWithEvidence(ctx, j, it, status, rows, msg, ms, nil, save)
}
