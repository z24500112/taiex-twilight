package jobs

import (
	"context"

	"github.com/jackc/pgx/v5"
	"twstock/internal/analysis"
	"twstock/internal/store"
)

func loadDirectionLots(ctx context.Context, tx pgx.Tx, symbol, listed, from, to string, days []analysis.Day, index map[string]int) error {
	rows, err := tx.Query(ctx, store.ChipCalendarSQL+`
		SELECT date::text FROM (
			(SELECT date FROM dates WHERE date < $3::date ORDER BY date DESC LIMIT 19)
			UNION ALL SELECT date FROM dates WHERE date >= $3::date
		) sessions ORDER BY date`, symbol, to, from)
	if err != nil {
		return err
	}
	sessions, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (analysis.ChipDay, error) {
		var day analysis.ChipDay
		err := row.Scan(&day.Date)
		return day, err
	})
	if err != nil || len(sessions) == 0 {
		return err
	}
	detail, err := store.BranchDays(ctx, tx, symbol, sessions[0].Date, to)
	if err != nil {
		return err
	}
	consecutive := 0
	for i, session := range sessions {
		if !detail[session.Date].Complete {
			consecutive = 0
			continue
		}
		consecutive++
		j, ok := index[session.Date]
		if !ok || session.Date < from {
			continue
		}
		m := &days[j].Metrics
		for _, window := range []struct {
			period int
			lots   **float64
		}{{1, &m.BrokerLots1}, {5, &m.BrokerLots5}, {10, &m.BrokerLots10}, {20, &m.BrokerLots20}} {
			if consecutive < window.period {
				break
			}
			rank := analysis.RankBrokerIntervalRounded(sessions, detail, "stock", listed, i, window.period, true)
			if rank.NetShares != nil {
				*window.lots = analysis.Ptr(*rank.NetShares / 1000)
			}
		}
	}
	return nil
}
