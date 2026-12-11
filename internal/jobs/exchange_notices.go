package jobs

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/disposition"
	"twstock/internal/provider"
	"twstock/internal/store"
)

// exchangeNoticeFirst is the first month of the exchanges' attention and
// disposition lists read: the counting windows of the first computed day
// (disposition.First) need thirty business days before it.
const exchangeNoticeFirst = "2021-06-01"

var exchangeNoticeMarkets = []string{"twse", "tpex"}

// dispositionLookahead is how far past a range its dispositions are asked
// for: the lists filter by the disposition period, not the announcement.
const dispositionLookahead = 21

// The exchanges' lists; tests replace them.
var (
	fetchAttention = func(ctx context.Context, o *provider.Official, market string, from, to time.Time) ([]provider.AttentionNotice, error) {
		return o.AttentionNotices(ctx, market, from, to)
	}
	fetchDispositions = func(ctx context.Context, o *provider.Official, market string, from, to time.Time) ([]provider.DispositionNotice, error) {
		return o.DispositionNotices(ctx, market, from, to)
	}
	fetchCandidates = func(ctx context.Context, o *provider.Official, market string) (string, []provider.DispositionCandidate, error) {
		return o.DispositionCandidates(ctx, market)
	}
)

// planExchangeNotices adds the ranges to read: each month of the history
// once (the month under way up to yesterday), the business days of the last
// two weeks, and from 17:00 the day itself with its candidate lists.
func (w *Worker) planExchangeNotices(ctx context.Context, now time.Time) error {
	today := now.Format(time.DateOnly)
	if _, err := w.S.DB.Exec(ctx, `INSERT INTO exchange_notice_imports(market,kind,start_date,end_date,final)
 SELECT m,k,s::date,LEAST((s+interval '1 month - 1 day')::date,$2::date-1),false
 FROM unnest($3::text[]) m,unnest(ARRAY['attention','disposition']) k,
  generate_series($1::date,date_trunc('month',$2::date-1),interval '1 month') s
 WHERE s::date<=$2::date-1 AND NOT EXISTS(SELECT 1 FROM exchange_notice_imports x
  WHERE x.market=m AND x.kind=k AND x.start_date=s::date AND x.end_date>x.start_date)
 ON CONFLICT DO NOTHING`, exchangeNoticeFirst, today, exchangeNoticeMarkets); err != nil {
		return err
	}
	if _, err := w.S.DB.Exec(ctx, `INSERT INTO exchange_notice_imports(market,kind,start_date,end_date)
 SELECT m,k,c.date,c.date FROM unnest($2::text[]) m,unnest(ARRAY['attention','disposition']) k,
  (SELECT date FROM calendar WHERE market='all' AND is_open AND date BETWEEN $1::date-14 AND $1::date-1) c
 ON CONFLICT DO NOTHING`, today, exchangeNoticeMarkets); err != nil {
		return err
	}
	var open bool
	if err := w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM calendar WHERE market='all' AND is_open AND date=$1::date)`, today).Scan(&open); err != nil {
		return err
	}
	if open && now.Hour() >= 17 {
		_, err := w.S.DB.Exec(ctx, `INSERT INTO exchange_notice_imports(market,kind,start_date,end_date)
 SELECT m,k,$1::date,$1::date FROM unnest($2::text[]) m,unnest(ARRAY['attention','disposition','candidates']) k
 ON CONFLICT DO NOTHING`, today, exchangeNoticeMarkets)
		return err
	}
	return nil
}

// syncExchangeNotices reads the due ranges of the exchanges' lists, the
// days first (newest first), then the history's months, which wait while
// the post-close imports run; 25 seconds a call at most. A day is read
// again every half hour until 08:00 the next morning, when it is final;
// a range wholly before yesterday is final when read. Each read replaces the
// range's rows, and the computed days it reaches are computed again.
func (w *Worker) syncExchangeNotices(ctx context.Context, now time.Time) error {
	if err := w.planExchangeNotices(ctx, now); err != nil {
		return err
	}
	official := provider.NewOfficialWithStore(w.S)
	official.HTTP.Timeout = 20 * time.Second
	deadline := time.Now().Add(25 * time.Second)
	var failures []error
	for time.Now().Before(deadline) {
		var market, kind, start, end string
		err := w.S.DB.QueryRow(ctx, `UPDATE exchange_notice_imports SET next_attempt=now()+interval '15 minutes' WHERE (market,kind,start_date,end_date)=(
 SELECT market,kind,start_date,end_date FROM exchange_notice_imports WHERE NOT final AND next_attempt<=now()
  AND (start_date=end_date OR NOT EXISTS(SELECT 1 FROM postclose_days WHERE finished_at IS NULL AND starts_at<=now()))
 ORDER BY start_date=end_date DESC,start_date DESC,kind LIMIT 1)
 RETURNING market,kind,start_date::text,end_date::text`).Scan(&market, &kind, &start, &end)
		if errors.Is(err, pgx.ErrNoRows) {
			return errors.Join(failures...)
		}
		if err != nil {
			return err
		}
		rows, err := w.readExchangeNotices(ctx, official, market, kind, start, end)
		if err != nil {
			// The range waits a quarter of an hour, or the source's cooldown,
			// which ends this call; the other ranges go on.
			var cooldown *store.SourceCooldownError
			wait := "15 minutes"
			cooling := errors.As(err, &cooldown)
			if cooling {
				wait = fmt.Sprintf("%d seconds", int(cooldown.RetryAfter.Seconds())+1)
			}
			_, saveErr := w.S.DB.Exec(ctx, `UPDATE exchange_notice_imports SET error=$5,next_attempt=now()+$6::interval
 WHERE market=$1 AND kind=$2 AND start_date=$3::date AND end_date=$4::date`, market, kind, start, end, err.Error(), wait)
			failures = append(failures, fmt.Errorf("%s %s %s: %w", market, kind, start, errors.Join(err, saveErr)))
			if cooling || saveErr != nil {
				return errors.Join(failures...)
			}
			continue
		}
		// A day is final from 08:00 the next morning, and is read every half
		// hour until 23:00, then at 07:30; the history is final at once.
		day, _ := time.ParseInLocation(time.DateOnly, end, now.Location())
		morning := day.AddDate(0, 0, 1)
		final := !now.Before(morning.Add(8 * time.Hour))
		next := now.Add(30 * time.Minute)
		if now.Hour() >= 23 && now.Before(morning.Add(7*time.Hour+30*time.Minute)) {
			next = morning.Add(7*time.Hour + 30*time.Minute)
		}
		if _, err = w.S.DB.Exec(ctx, `UPDATE exchange_notice_imports SET imported_at=now(),row_count=$5,error=NULL,final=$6,
 next_attempt=now()+$7*interval '1 second' WHERE market=$1 AND kind=$2 AND start_date=$3::date AND end_date=$4::date`,
			market, kind, start, end, rows, final, int(next.Sub(now).Seconds())); err != nil {
			return err
		}
		if kind != "candidates" {
			if err = disposition.Invalidate(ctx, w.S, start, end); err != nil {
				return err
			}
		}
	}
	return errors.Join(failures...)
}

// readExchangeNotices reads one range and replaces its rows. A candidate
// list is stored under its own date, which before the day's list is out is
// the day before: then the day's range stays unread.
func (w *Worker) readExchangeNotices(ctx context.Context, o *provider.Official, market, kind, start, end string) (int, error) {
	from, _ := time.Parse(time.DateOnly, start)
	to, _ := time.Parse(time.DateOnly, end)
	switch kind {
	case "attention":
		rows, err := fetchAttention(ctx, o, market, from, to)
		if err != nil {
			return 0, err
		}
		return len(rows), pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, `DELETE FROM exchange_attention WHERE market=$1 AND date BETWEEN $2::date AND $3::date`, market, start, end); err != nil {
				return err
			}
			for _, r := range rows {
				if r.Date < start || r.Date > end {
					continue
				}
				clauses := make([]int16, 0, len(r.Clauses))
				for _, c := range r.Clauses {
					clauses = append(clauses, int16(c))
				}
				if _, err := tx.Exec(ctx, `INSERT INTO exchange_attention(market,date,symbol,name,clauses,counted,description,close,pe)
 SELECT $1,$2::date,$3,$4,$5,$6,$7,$8,$9 WHERE EXISTS(SELECT 1 FROM instruments WHERE symbol=$3)
 ON CONFLICT(symbol,date,market) DO UPDATE SET name=excluded.name,clauses=excluded.clauses,counted=excluded.counted,
  description=excluded.description,close=excluded.close,pe=excluded.pe`,
					market, r.Date, r.Symbol, r.Name, clauses, r.Counted(), r.Description, r.Close, r.PE); err != nil {
					return err
				}
			}
			return nil
		})
	case "disposition":
		// Both exchanges answer the dispositions whose period meets the
		// range, and a period starts the business day after its
		// announcement: three weeks past the range reach every one announced
		// in it (checked 2026-12-12, future dates included).
		rows, err := fetchDispositions(ctx, o, market, from, to.AddDate(0, 0, dispositionLookahead))
		if err != nil {
			return 0, err
		}
		return len(rows), pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, `DELETE FROM exchange_dispositions WHERE market=$1 AND announced_on BETWEEN $2::date AND $3::date`, market, start, end); err != nil {
				return err
			}
			for _, r := range rows {
				if r.Announced < start || r.Announced > end {
					continue
				}
				if _, err := tx.Exec(ctx, `INSERT INTO exchange_dispositions(market,announced_on,symbol,name,condition,measure,period_start,period_end,
 repeat,day_trade,match_minutes,prepay,content)
 SELECT $1,$2::date,$3,$4,$5,$6,$7::date,$8::date,$9,$10,$11,$12,$13 WHERE EXISTS(SELECT 1 FROM instruments WHERE symbol=$3)
 ON CONFLICT(symbol,announced_on,period_start,market) DO UPDATE SET name=excluded.name,condition=excluded.condition,measure=excluded.measure,
  period_end=excluded.period_end,repeat=excluded.repeat,day_trade=excluded.day_trade,match_minutes=excluded.match_minutes,
  prepay=excluded.prepay,content=excluded.content`,
					market, r.Announced, r.Symbol, r.Name, r.Condition, r.Measure, r.Start, r.End, r.Repeat, r.DayTrade, r.MatchMinutes, r.Prepay, r.Content); err != nil {
					return err
				}
			}
			return nil
		})
	case "candidates":
		date, rows, err := fetchCandidates(ctx, o, market)
		if err != nil {
			return 0, err
		}
		if date == "" {
			return 0, fmt.Errorf("處置候選名單沒有日期")
		}
		if err = pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, `DELETE FROM exchange_disposition_candidates WHERE market=$1 AND date=$2::date`, market, date); err != nil {
				return err
			}
			for _, r := range rows {
				if _, err := tx.Exec(ctx, `INSERT INTO exchange_disposition_candidates(market,date,symbol,name,situation) VALUES($1,$2::date,$3,$4,$5)
 ON CONFLICT DO NOTHING`, market, date, r.Symbol, r.Name, r.Situation); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			return 0, err
		}
		if date != start {
			return 0, fmt.Errorf("處置候選名單還是 %s 的", date)
		}
		return len(rows), nil
	}
	return 0, fmt.Errorf("unknown exchange notice kind %q", kind)
}
