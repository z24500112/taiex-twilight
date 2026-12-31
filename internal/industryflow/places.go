package industryflow

import (
	"context"
	"math"
	"slices"
	locks "sync"

	"github.com/jackc/pgx/v5"

	"twstock/internal/store"
)

// How an industry stood on a day, for the conditions of 快速選股 (user,
// 2026-12-27). The figures are those the page shows by default, 近 5 天合計:
// playFrames in web/src/industry-flow.ts computes the same.
const (
	placeSpan   = 5
	placeBefore = 20
	// PlaceWarmup is how many days come before the first with figures.
	PlaceWarmup = placeSpan - 1 + placeBefore/2
)

// PlacesAlgorithm names how the figures are computed.
const PlacesAlgorithm = "industry-flow-5d-v1"

// Place is an industry over the five trading days up to a day: how much its
// part of the market's turnover changed from its average part of the twenty
// days before (percentage points), and what the institutions and the top
// fifteen brokers bought net (hundred million NT dollars), nil while the
// day's are not in. A rank counts from 1, the most bought first; 0 without
// the figure.
type Place struct {
	Industry                        string
	Share, Institutions, Broker     *float64
	ShareRank, InstRank, BrokerRank int
}

type flowDay struct {
	date   string
	total  float64
	values map[string][3]*float64 // turnover, institutions, brokers
}

// Places are the industries' places of the days from..to, by day and
// industry. An industry nothing of traded in the five days has none.
func Places(ctx context.Context, q querier, from, to string) (map[string]map[string]Place, error) {
	rows, err := q.Query(ctx, `SELECT date::text,industry,amount,foreign_net+trust_net+dealer_net,broker_net FROM industry_flow_days
 WHERE date<=$2::date AND date>=(SELECT COALESCE(min(date),$1::date) FROM (SELECT date FROM industry_flow_marks WHERE date<=$1::date ORDER BY date DESC LIMIT $3) d) ORDER BY date`, from, to, placeSpan+placeBefore)
	if err != nil {
		return nil, err
	}
	days := []flowDay{}
	names := map[string]bool{}
	var date, name string
	var amount float64
	var inst, broker *float64
	if _, err = pgx.ForEachRow(rows, []any{&date, &name, &amount, &inst, &broker}, func() error {
		if len(days) == 0 || days[len(days)-1].date != date {
			days = append(days, flowDay{date: date, values: map[string][3]*float64{}})
		}
		d, traded := &days[len(days)-1], amount
		d.total += amount
		d.values[name] = [3]*float64{&traded, inst, broker}
		names[name] = true
		return nil
	}); err != nil {
		return nil, err
	}
	out := map[string]map[string]Place{}
	for n := PlaceWarmup; n < len(days); n++ {
		if days[n].date < from {
			continue
		}
		out[days[n].date] = placesOf(days, n, names)
	}
	return out, nil
}

func placesOf(days []flowDay, n int, names map[string]bool) map[string]Place {
	first := n - placeSpan + 1
	window, base := days[first:n+1], days[max(0, first-placeBefore):first]
	all := 0.
	for _, d := range window {
		all += d.total
	}
	places := map[string]Place{}
	for name := range names {
		var sums [3]float64
		for _, d := range window {
			for k, v := range d.values[name] {
				if v != nil {
					sums[k] += *v
				}
			}
		}
		if sums[0] <= 0 || all <= 0 {
			continue
		}
		past := 0.
		for _, d := range base {
			if v := d.values[name][0]; v != nil && d.total > 0 {
				past += *v / d.total * 100
			}
		}
		p, share := Place{Industry: name}, sums[0]/all*100-past/float64(len(base))
		p.Share = &share
		places[name] = p
		// The last day's are in for every industry or for none.
		if known(days[n], 1) {
			v := sums[1] / 1e8
			p.Institutions = &v
		}
		if known(days[n], 2) {
			v := sums[2] / 1e8
			p.Broker = &v
		}
		places[name] = p
	}
	rank(places, func(p *Place) (*float64, *int) { return p.Share, &p.ShareRank })
	rank(places, func(p *Place) (*float64, *int) { return p.Institutions, &p.InstRank })
	rank(places, func(p *Place) (*float64, *int) { return p.Broker, &p.BrokerRank })
	return places
}

func known(d flowDay, k int) bool {
	for _, v := range d.values {
		if v[k] != nil {
			return true
		}
	}
	return false
}

func rank(places map[string]Place, of func(*Place) (*float64, *int)) {
	order := make([]string, 0, len(places))
	value := map[string]float64{}
	for name, p := range places {
		if v, _ := of(&p); v != nil && !math.IsNaN(*v) {
			order = append(order, name)
			value[name] = *v
		}
	}
	slices.SortFunc(order, func(a, b string) int {
		switch {
		case value[a] > value[b]:
			return -1
		case value[a] < value[b]:
			return 1
		case a < b:
			return -1
		}
		return 1
	})
	for i, name := range order {
		p := places[name]
		_, at := of(&p)
		*at = i + 1
		places[name] = p
	}
}

// A screening asks for the same days once a stock.
var placesRead struct {
	locks.Mutex
	entries map[string]placesEntry
}

type placesEntry struct {
	from, stamp string
	days        map[string]map[string]Place
}

// SymbolPlaces are the places of a stock's industry on the days from..to, by
// day. Asking with the same to for one stock after another reads the days
// once, and again when one of them was computed anew.
func SymbolPlaces(ctx context.Context, s *store.Store, symbol, from, to string) (map[string]Place, error) {
	names, err := classes.Names(ctx, s)
	if err != nil {
		return nil, err
	}
	name := names[symbol]
	if name == "" { // as Refresh names it
		if err = s.DB.QueryRow(ctx, `SELECT COALESCE(max(NULLIF(industry,'')),'未分類') FROM instruments WHERE symbol=$1`, symbol).Scan(&name); err != nil {
			return nil, err
		}
	}
	days, err := cachedPlaces(ctx, s, from, to)
	if err != nil {
		return nil, err
	}
	out := map[string]Place{}
	for date, places := range days {
		if p, ok := places[name]; ok && date >= from {
			out[date] = p
		}
	}
	return out, nil
}

func cachedPlaces(ctx context.Context, s *store.Store, from, to string) (map[string]map[string]Place, error) {
	placesRead.Lock()
	defer placesRead.Unlock()
	var stamp string
	if err := s.DB.QueryRow(ctx, `SELECT current_database()||'|'||count(*)||'|'||COALESCE(max(computed_at)::text,'') FROM industry_flow_marks WHERE date<=$1::date`, to).Scan(&stamp); err != nil {
		return nil, err
	}
	have, ok := placesRead.entries[to]
	if ok && have.stamp == stamp && have.from <= from {
		return have.days, nil
	}
	if ok && have.stamp == stamp {
		from = min(from, have.from)
	}
	days, err := Places(ctx, s.DB, from, to)
	if err != nil {
		return nil, err
	}
	if placesRead.entries == nil || len(placesRead.entries) >= 8 {
		placesRead.entries = map[string]placesEntry{}
	}
	placesRead.entries[to] = placesEntry{from: from, stamp: stamp, days: days}
	return days, nil
}

// Settled is whether a day was computed from the rows there are now: its
// industries are added up a little after an import ends.
func Settled(ctx context.Context, s *store.Store, day string) (bool, error) {
	var stored string
	if err := s.DB.QueryRow(ctx, `SELECT COALESCE((SELECT signature FROM industry_flow_marks WHERE date=$1::date),'')`, day).Scan(&stored); err != nil || stored == "" {
		return false, err
	}
	now, err := marks(ctx, s.DB, []string{day}, "")
	if err != nil {
		return false, err
	}
	return rowsOf(now[day]) != "" && rowsOf(now[day]) == rowsOf(stored), nil
}

// rowsOf is the part of a mark that tells the rows: after the version and
// the classification.
func rowsOf(mark string) string {
	for range 2 {
		i := slices.Index([]byte(mark), '|')
		if i < 0 {
			return ""
		}
		mark = mark[i+1:]
	}
	return mark
}

// IndustriesOf are the industries of stocks, as a day names them.
func IndustriesOf(ctx context.Context, s *store.Store, symbols []string) (map[string]string, error) {
	names, err := classes.Names(ctx, s)
	if err != nil {
		return nil, err
	}
	rows, err := s.DB.Query(ctx, `SELECT symbol,COALESCE(NULLIF(industry,''),'未分類') FROM instruments WHERE symbol=ANY($1)`, symbols)
	if err != nil {
		return nil, err
	}
	out := map[string]string{}
	var symbol, own string
	_, err = pgx.ForEachRow(rows, []any{&symbol, &own}, func() error {
		if out[symbol] = own; names[symbol] != "" {
			out[symbol] = names[symbol]
		}
		return nil
	})
	return out, err
}
