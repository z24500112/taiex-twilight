package research

import (
	"context"
	"fmt"
	"twstock/internal/store"
)

// The market a condition may read (research-v18): the TAIEX's and the TPEx
// index's official daily close, and the simple average of each one's last n
// closes. A stock's bar takes the values of its own date, the same for every
// stock that day; a minute strategy takes the day before's, as with any daily
// value.

var marketIndices = []struct{ Product, ID, Name string }{{"TAIEX", "taiex", "加權指數"}, {"TPEX", "tpex", "櫃買指數"}}

var marketPeriods = []int{5, 10, 20, 60, 120, 240}

// marketField gives the index product a market field reads and its average's
// period, 0 for the close.
func marketField(id string) (product string, period int, ok bool) {
	for _, m := range marketIndices {
		if id == m.ID+"_close" {
			return m.Product, 0, true
		}
		for _, n := range marketPeriods {
			if id == fmt.Sprintf("%s_sma%d", m.ID, n) {
				return m.Product, n, true
			}
		}
	}
	return "", 0, false
}

type indexClose struct {
	Date  string
	Close float64
}

// marketValues gives each index day's values of fields (field → period), the
// days in order. An average of fewer than its period of closes, or over a
// close that is not positive, has no value.
func marketValues(closes []indexClose, fields map[string]int) map[string]map[string]float64 {
	out := map[string]map[string]float64{}
	for i, c := range closes {
		day := map[string]float64{}
		for key, n := range fields {
			if n == 0 {
				if c.Close > 0 {
					day[key] = c.Close
				}
				continue
			}
			if i < n-1 {
				continue
			}
			sum, valid := 0., true
			for _, p := range closes[i-n+1 : i+1] {
				valid = valid && p.Close > 0
				sum += p.Close
			}
			if valid {
				day[key] = sum / float64(n)
			}
		}
		out[c.Date] = day
	}
	return out
}

// marketNeeds groups d's market fields by index.
func marketNeeds(d Definition) map[string]map[string]int {
	out := map[string]map[string]int{}
	for key := range NeededFields(d) {
		if product, n, ok := marketField(key); ok {
			if out[product] == nil {
				out[product] = map[string]int{}
			}
			out[product][key] = n
		}
	}
	return out
}

// applyMarketFields gives the bars the market values of their dates. A date
// without its index's close leaves the fields without a value.
func applyMarketFields(ctx context.Context, src loadSource, bars []Bar, d Definition) error {
	needs := marketNeeds(d)
	if len(needs) == 0 || len(bars) == 0 {
		return nil
	}
	end := bars[len(bars)-1].Date
	for product, fields := range needs {
		closes, err := src.indexCloses(ctx, product, end)
		if err != nil {
			return err
		}
		values := marketValues(closes, fields)
		for i := range bars {
			for key, v := range values[bars[i].Date] {
				bars[i].Values[key] = v
			}
		}
	}
	return nil
}

const indexClosesSQL = `SELECT DISTINCT ON (trading_date) trading_date::text, (payload->>'close')::float8 FROM market_bars
WHERE product=$1 AND contract='' AND resolution='day' AND session='day' AND source_kind='official' AND trading_date<=$2::date
AND payload->>'close' IS NOT NULL AND coalesce((payload->>'forming')::boolean,false)=false
ORDER BY trading_date, revision DESC`

func (d dbSource) indexCloses(ctx context.Context, product, end string) ([]indexClose, error) {
	rows, err := d.s.DB.Query(ctx, indexClosesSQL, product, end)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []indexClose{}
	for rows.Next() {
		var c indexClose
		if err = rows.Scan(&c.Date, &c.Close); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// A screening run's dates all end by its end: one read of an index serves
// them, each bar taking its own date's values.
func (c *screenCache) indexCloses(ctx context.Context, product, end string) ([]indexClose, error) {
	if end > c.end {
		return c.db.indexCloses(ctx, product, end)
	}
	if c.indices == nil {
		c.indices = map[string][]indexClose{}
	}
	if _, ok := c.indices[product]; !ok {
		closes, err := c.db.indexCloses(ctx, product, c.end)
		if err != nil {
			return nil, err
		}
		c.indices[product] = closes
	}
	return c.indices[product], nil
}

// inspectMarketFields: a market field needs its index's official close on
// every open day of the range, and an average its period of closes by the
// range's start.
func inspectMarketFields(ctx context.Context, s *store.Store, d Definition, start, end, version string) ([]Missing, error) {
	out := []Missing{}
	needs := marketNeeds(d)
	if len(needs) > 0 && !marketIndex(version) {
		return append(out, Missing{Reason: "大盤條件需要計算版本 " + EngineVersion}), nil
	}
	for _, m := range marketIndices {
		fields, ok := needs[m.Product]
		if !ok {
			continue
		}
		dataset := m.Name + "正式日線"
		var count int
		var first, last string
		if err := s.DB.QueryRow(ctx, `SELECT count(*), coalesce(min(c.date)::text,''), coalesce(max(c.date)::text,'') FROM (SELECT DISTINCT date FROM calendar WHERE is_open AND date BETWEEN $2::date AND $3::date) c
WHERE NOT EXISTS(SELECT 1 FROM market_bars b WHERE b.product=$1 AND b.contract='' AND b.resolution='day' AND b.session='day' AND b.source_kind='official' AND b.trading_date=c.date AND b.payload->>'close' IS NOT NULL)`, m.Product, start, end).Scan(&count, &first, &last); err != nil {
			return out, err
		}
		if count > 0 {
			out = append(out, Missing{Dataset: dataset, Start: first, End: last, Count: count, Reason: m.Name + "缺正式日線收盤，大盤條件無法計算"})
		}
		longest := 0
		for _, n := range fields {
			longest = max(longest, n)
		}
		if longest > 1 {
			var before int
			if err := s.DB.QueryRow(ctx, `SELECT count(DISTINCT trading_date) FROM market_bars WHERE product=$1 AND contract='' AND resolution='day' AND session='day' AND source_kind='official' AND trading_date<$2::date AND payload->>'close' IS NOT NULL`, m.Product, start).Scan(&before); err != nil {
				return out, err
			}
			if before < longest-1 {
				out = append(out, Missing{Dataset: dataset, End: start, Count: longest - 1 - before, Reason: fmt.Sprintf("%s %d 日均線在回測起日需要前 %d 個指數交易日，只有 %d 個；請把起日往後移", m.Name, longest, longest-1, before)})
			}
		}
	}
	return out, nil
}
