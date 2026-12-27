package research

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/industryflow"
	"twstock/internal/store"
)

// When everything a screening of the newest day reads is in (自動選股通知,
// user 2026-12-23). CheckReadiness only counts, so half an hour into an import
// it may already be satisfied; a run that starts by itself waits until the
// import of each source has ended as well.

// Arrival is how far one source is on a day.
type Arrival struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	// Done: its import has ended and the day has its usual number of stocks.
	Done     bool `json:"done"`
	Have     int  `json:"have"`
	Expected int  `json:"expected"`
}

// WaitedSources are what a run of d on the newest day waits for, in the order
// of the readiness list. The weekly 大戶持股 and what counts from its
// announcement (財報, 營收) are not waited for: a run reads the newest there is.
func WaitedSources(d ScreenDefinition) []string {
	sources := waitedSources(NeededFields(d.Research()))
	if len(d.TextScripts()) > 0 {
		sources = append(sources, sessionSource)
	}
	return sources
}

func waitedSources(fields map[string]bool) []string {
	needed := map[string]bool{"price": true}
	for _, f := range Fields {
		if fields[f.ID] {
			needed[readinessSourceOf(f)] = true
		}
	}
	out := []string{}
	for _, s := range readinessSources {
		if needed[s.ID] && s.ID != "holder" {
			out = append(out, s.ID)
		}
	}
	return out
}

func readinessSourceByID(id string) (readinessSource, bool) {
	i := slices.IndexFunc(readinessSources, func(s readinessSource) bool { return s.ID == id })
	if i < 0 {
		return readinessSource{}, false
	}
	return readinessSources[i], true
}

// SourceName is a source as the pages name it.
func SourceName(id string) string {
	s, _ := readinessSourceByID(id)
	return s.Name
}

// Releases is how far a day's evening import is: each release by its
// source/dataset, or over as a whole.
type Releases struct {
	Known    bool // the day has an import
	Finished bool
	States   map[string]string
}

// DayReleases reads a day's import.
func DayReleases(ctx context.Context, s *store.Store, day string) (Releases, error) {
	out := Releases{States: map[string]string{}}
	err := s.DB.QueryRow(ctx, `SELECT finished_at IS NOT NULL FROM postclose_days WHERE day=$1::date`, day).Scan(&out.Finished)
	if err == pgx.ErrNoRows {
		return out, nil
	}
	if err != nil {
		return out, err
	}
	out.Known = true
	if out.Finished {
		return out, nil
	}
	rows, err := s.DB.Query(ctx, `SELECT source||'/'||dataset,state FROM postclose_release_status WHERE day=$1::date`, day)
	if err != nil {
		return out, err
	}
	var name, state string
	_, err = pgx.ForEachRow(rows, []any{&name, &state}, func() error { out.States[name] = state; return nil })
	return out, err
}

// Ended: nothing more of a source is coming, as far as the import knows. A
// day or a source without one leaves only the count to tell.
func (r Releases) Ended(id string) bool {
	source, _ := readinessSourceByID(id)
	state, ok := r.States[source.release]
	return !r.Known || r.Finished || !ok || state == "completed" || state == "completed_with_errors"
}

// SourceArrival says whether a source is all in on day.
func SourceArrival(ctx context.Context, s *store.Store, id, day string, releases Releases) (Arrival, error) {
	source, ok := readinessSourceByID(id)
	if id == sessionSource {
		settled, err := minutesSettled(ctx, s, day, time.Now())
		return Arrival{ID: id, Name: source.Name, Done: settled && releases.Ended(id)}, err
	}
	if !ok || source.count == "" {
		return Arrival{}, fmt.Errorf("unknown source %q", id)
	}
	out := Arrival{ID: id, Name: source.Name}
	rows, err := s.DB.Query(ctx, `SELECT date::text FROM (SELECT date FROM calendar WHERE is_open UNION SELECT date FROM prices p WHERE NOT EXISTS(SELECT 1 FROM calendar c WHERE c.date=p.date)) d
 WHERE date<$1::date ORDER BY d.date DESC LIMIT $2`, day, readinessDays)
	if err != nil {
		return out, err
	}
	days, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return out, err
	}
	slices.Reverse(days)
	days = append(days, day)
	counts, err := readinessCounts(ctx, s, source, days, false)
	if err != nil {
		return out, err
	}
	out.Have = counts[len(counts)-1]
	for _, n := range counts[:len(counts)-1] {
		out.Expected = max(out.Expected, n)
	}
	out.Done = releases.Ended(id) && out.Have > 0 && float64(out.Have) >= float64(out.Expected)*source.share
	if out.Done && id == "rank" {
		// Computed from the institutions' rows a little after they are in.
		err = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM foreign_trust_rank_days r WHERE r.date=$1::date
 AND split_part(r.signature,'|',2)::bigint=(SELECT count(*) FROM prices p JOIN institutional n USING(symbol,date) WHERE p.date=$1::date AND p.market IN ('twse','tpex'))
 AND split_part(r.signature,'|',3)::bigint=(SELECT COALESCE(max(n.revision),0) FROM prices p JOIN institutional n USING(symbol,date) WHERE p.date=$1::date AND p.market IN ('twse','tpex')))`, day).Scan(&out.Done)
	}
	if out.Done && strings.HasPrefix(id, "flow") {
		out.Done, err = industryflow.Settled(ctx, s, day)
	}
	if out.Done && id == "institution" {
		// The day is compared with the exchanges' reports right after its rows
		// are in, and the stocks without any get their zeros then: wait for it,
		// though not for long.
		err = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM coverage WHERE symbol='' AND dataset='institutions' AND source='official_check' AND start_date=$1::date AND end_date=$1::date)
 OR NOT EXISTS(SELECT 1 FROM dataset_schedule_runs WHERE dataset='TaiwanStockInstitutionalInvestorsBuySell' AND target_date=$1::date AND finished_at>now()-interval '15 minutes')`, day).Scan(&out.Done)
	}
	return out, err
}

// UsualArrivals are the clock times the sources were all in by on the latest
// days: the middle of up to five, 20:33. A source never seen to end has none.
func UsualArrivals(ctx context.Context, s *store.Store, ids []string) (map[string]string, error) {
	out := map[string]string{}
	for _, id := range ids {
		source, ok := readinessSourceByID(id)
		if !ok {
			continue
		}
		var minutes *int
		// The minute of the day it is of, past midnight counting on.
		const middle = `SELECT (percentile_disc(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (ended AT TIME ZONE 'Asia/Taipei')-day::timestamp)))::int/60 FROM (`
		if err := s.DB.QueryRow(ctx, middle+`SELECT * FROM (
 SELECT r.target_date AS day,r.finished_at AS ended FROM dataset_schedule_runs r WHERE 'stock/'||r.dataset=$1 AND r.finished_at IS NOT NULL
 UNION ALL SELECT m.date,j.updated_at FROM market_schedule_runs m JOIN jobs j ON j.id=m.job_id WHERE 'market/'||m.dataset=$1 AND j.state IN ('completed','completed_with_errors')
 UNION ALL SELECT (j.params->>'end')::date,j.updated_at FROM jobs j WHERE 'chips/'||(j.params->>'purpose')=$1 AND j.params->>'purpose'='chip-market-daily' AND j.state IN ('completed','completed_with_errors')
 ) e WHERE day>current_date-21 AND ended<day::timestamp AT TIME ZONE 'Asia/Taipei'+interval '32 hours' ORDER BY day DESC LIMIT 5) x`, source.release).Scan(&minutes); err != nil {
			return nil, err
		}
		if minutes != nil {
			out[id] = time.Date(2000, 1, 1, 0, *minutes, 0, 0, time.UTC).Format("15:04")
		}
	}
	return out, nil
}
