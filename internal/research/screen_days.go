package research

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"

	"github.com/jackc/pgx/v5"

	"twstock/internal/store"
)

// DaysOfOneStock is why a template cannot tell the days it selected a stock,
// or nil (K線標籤; user, 2026-12-31): a script is calculated by the script
// service, and 盤中價 has its days read minute by minute.
func (d ScreenDefinition) DaysOfOneStock() error {
	switch {
	case d.Pine != nil:
		return fmt.Errorf("這個範本用的是 Pine 選股器，請改用「Pine 腳本」標籤")
	case len(d.TextScripts()) > 0:
		return fmt.Errorf("這個範本含有 Pine 腳本文字條件，請改用「Pine 腳本」標籤")
	case d.HasIntraday():
		return fmt.Errorf("這個範本含有盤中價條件，日 K 標籤還不支援")
	}
	return nil
}

// ScreenDays are the trading days from start to end on which a screening of d
// by member uid selects the stock: those of the screening page, its scope
// included. The days are judged as a backtest's pool judges them (poolJudge).
func ScreenDays(ctx context.Context, s *store.Store, d ScreenDefinition, symbol, start, end string, uid int64) ([]string, error) {
	if err := d.DaysOfOneStock(); err != nil {
		return nil, err
	}
	dates, err := screenedDays(ctx, s, start, end)
	if err != nil {
		return nil, err
	}
	stock, err := stockScope(ctx, s.DB, d, symbol, dates, uid)
	if err != nil {
		return nil, err
	}
	days := []string{}
	if len(stock.days) == 0 {
		return days, nil
	}
	// The days of a template with a memory (KD, MACD, days in a row) are
	// judged one by one, each from years before it: a few at once.
	parts := 1
	if poolLookback(d.Research(), EngineVersion) == 0 {
		parts = min(screenDaysParts, 1+len(stock.days)/60)
	}
	found, failed := make([][]string, parts), make([]error, parts)
	var wg sync.WaitGroup
	for part := range parts {
		own := &poolStock{stock.variants, stock.days[len(stock.days)*part/parts : len(stock.days)*(part+1)/parts]}
		wg.Add(1)
		go func() {
			defer wg.Done()
			judge := newPoolJudge(s, d, EngineVersion, symbol, dates, own)
			for _, day := range own.days {
				status, err := judge.status(ctx, own.variants[day.variant], dates[day.date])
				if err != nil {
					failed[part] = err
					return
				}
				if status == "matched" {
					found[part] = append(found[part], dates[day.date])
				}
			}
		}()
	}
	wg.Wait()
	for part := range parts {
		if failed[part] != nil {
			return nil, failed[part]
		}
		days = append(days, found[part]...)
	}
	return days, nil
}

// screenDaysParts is how many parts of a stock's days are judged at once.
const screenDaysParts = 4

// stockScope is ScreenUniverse for one stock on every one of dates: the days
// the template's scope holds it.
func stockScope(ctx context.Context, db screenQuery, d ScreenDefinition, symbol string, dates []string, uid int64) (*poolStock, error) {
	if d.Symbols == nil {
		d.Symbols = []string{}
	}
	index := make(map[string]int, len(dates))
	for i, date := range dates {
		index[date] = i
	}
	rows, err := db.Query(ctx, `SELECT asked.date::text,held.stock FROM unnest($1::date[]) WITH ORDINALITY asked(date,n)
		CROSS JOIN LATERAL (`+strings.ReplaceAll(universeSQL, "$1::date", "asked.date")+`) held(stock) ORDER BY asked.n`,
		dates, d.Symbols, d.IncludeETF, d.Markets, d.WatchOnly, uid, d.CapitalTiers, nil, d.WatchGroupIDs, symbol)
	if err != nil {
		return nil, err
	}
	out, variants := &poolStock{}, map[string]int{}
	var date string
	var inst Instrument
	_, err = pgx.ForEachRow(rows, []any{&date, &inst}, func() error {
		key, err := json.Marshal(inst)
		if err != nil {
			return err
		}
		v, ok := variants[string(key)]
		if !ok {
			v = len(out.variants)
			out.variants, variants[string(key)] = append(out.variants, inst), v
		}
		out.days = append(out.days, poolDay{index[date], v})
		inst = Instrument{}
		return nil
	})
	return out, err
}
