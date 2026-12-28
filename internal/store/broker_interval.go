package store

import (
	"context"
	"github.com/jackc/pgx/v5"
	"twstock/internal/analysis"
)

// Used by the stock chart and short-term direction so both rank the same sessions.
const ChipCalendarSQL = `WITH bounds AS (
	 SELECT min(date) first_date FROM prices WHERE symbol=$1 AND date<=$2::date
	), dates AS (
	 SELECT date FROM calendar WHERE is_open AND date<=$2::date AND date>=COALESCE(
	 (SELECT min(date) FROM (SELECT DISTINCT date FROM calendar,bounds WHERE is_open AND date<first_date ORDER BY date DESC LIMIT 29) warm), (SELECT first_date FROM bounds))
	 UNION SELECT date FROM prices WHERE symbol=$1 AND date<=$2::date
	) `

// Daily ranking needs only daily counts, so keep the individual branches in PostgreSQL.
func (s *Store) DailyBranchCounts(ctx context.Context, symbol, start, end string) (map[string]*analysis.BrokerBranchCounts, error) {
	rows, err := s.DB.Query(ctx, `SELECT date::text, count(*) FILTER (WHERE buy>0),
		count(*) FILTER (WHERE sell>0), max(revision) FROM effective_broker_branch_daily
		WHERE symbol=$1 AND date BETWEEN $2::date AND $3::date GROUP BY date`, symbol, start, end)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	counts := make(map[string]*analysis.BrokerBranchCounts)
	for rows.Next() {
		var date string
		var buyers, sellers int
		var revision int64
		if err := rows.Scan(&date, &buyers, &sellers, &revision); err != nil {
			return nil, err
		}
		counts[date] = analysis.NewBrokerBranchCounts(buyers, sellers, revision)
	}
	return counts, rows.Err()
}

// BranchRevisions names the branch days of a range by their dates, revisions and
// sources, without reading a branch: a day's branches never change within one
// revision, and a day that is withdrawn leaves the text.
func (s *Store) BranchRevisions(ctx context.Context, symbol, start, end string) (string, error) {
	var out string
	err := s.DB.QueryRow(ctx, `SELECT COALESCE(string_agg(concat_ws(':',date,revision,row_count,source),'|' ORDER BY date),'')
 FROM effective_broker_branch_days WHERE symbol=$1 AND date BETWEEN $2::date AND $3::date`, symbol, start, end).Scan(&out)
	return out, err
}

func (s *Store) BranchDays(ctx context.Context, symbol, start, end string) (map[string]analysis.BranchDay, error) {
	return BranchDays(ctx, s.DB, symbol, start, end)
}

func BranchDays(ctx context.Context, db interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, symbol, start, end string) (map[string]analysis.BranchDay, error) {
	// The dates are given to the branches as well: a join passes on only the
	// symbol, and every year of its archive would be opened to read one month.
	rows, err := db.Query(ctx, `SELECT d.date::text,d.revision,d.source,b.branch_id,b.name,b.buy::float8,b.sell::float8 FROM effective_broker_branch_days d
 LEFT JOIN (SELECT * FROM effective_broker_branch_daily WHERE symbol=$1 AND date BETWEEN $2::date AND $3::date) b USING(symbol,date) WHERE d.symbol=$1 AND d.date BETWEEN $2::date AND $3::date ORDER BY d.date,b.branch_id COLLATE "C"`, symbol, start, end)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]analysis.BranchDay{}
	for rows.Next() {
		var date, source string
		var rev int64
		var id, name *string
		var buy, sell *float64
		if err = rows.Scan(&date, &rev, &source, &id, &name, &buy, &sell); err != nil {
			return nil, err
		}
		day := out[date]
		day.Date = date
		day.Complete = true
		day.Revision = rev
		day.Source = source
		if id != nil {
			day.Branches = append(day.Branches, analysis.BranchNet{ID: *id, Name: *name, Buy: *buy, Sell: *sell, Net: *buy - *sell})
		}
		out[date] = day
	}
	return out, rows.Err()
}
