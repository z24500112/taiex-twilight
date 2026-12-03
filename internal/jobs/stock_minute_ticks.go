package jobs

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"twstock/internal/provider"
	"twstock/internal/store"
)

// Listed common shares use lots in the FinMind tape and shares in our bars.
// Keep the source's regular session separate from its fixed-price after-hours match.
func listedRegularTicks(rows []map[string]any, symbol, day string) (store.MinuteTicks, error) {
	minutes := map[string]int64{}
	for _, r := range rows {
		if provider.S(r, "stock_id") != symbol || provider.S(r, "date") != day {
			return nil, fmt.Errorf("個股逐筆代號或日期不符")
		}
		at, err := time.Parse("15:04:05", provider.S(r, "Time"))
		if err != nil {
			return nil, fmt.Errorf("個股逐筆時間格式不符")
		}
		hm := at.Format("1504")
		if hm == "1430" {
			continue
		}
		if hm < "0900" || hm > "1330" {
			return nil, fmt.Errorf("個股逐筆超出一般交易時段")
		}
		lots, err := strconv.ParseInt(provider.S(r, "volume"), 10, 64)
		if err != nil || lots <= 0 || lots > 1e9 {
			return nil, fmt.Errorf("個股逐筆張數格式不符")
		}
		minutes[strings.ReplaceAll(day, "-", "")+hm] += lots * 1000
	}
	if len(minutes) == 0 {
		return nil, nil
	}
	return store.MinuteTicks{store.TickSlice{TradingDay: day, Session: "regular"}: minutes}, nil
}

func (w *Worker) stockRetryTicks(ctx context.Context, c *provider.Client, it downloadItem) (store.MinuteTicks, error) {
	var eligible bool
	err := w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM instruments i JOIN prices p ON p.symbol=i.symbol
 WHERE i.symbol=$1 AND i.kind='stock' AND p.date=$2 AND p.market IN ('twse','tpex'))`, it.Symbol, it.Start).Scan(&eligible)
	if err != nil || !eligible {
		return nil, err
	}
	if err = w.waitProvider(ctx); err != nil {
		return nil, err
	}
	rows, err := c.Fetch(ctx, "TaiwanStockPriceTick", it.Symbol, it.Start, "")
	if err != nil {
		return nil, err
	}
	return listedRegularTicks(rows, it.Symbol, it.Start)
}
